"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { getBrowserClient } from "../lib/supabase-browser";
import { hourlyEquivalent, payType } from "../lib/pay";

const STATUSES = ["New", "Saved", "Applied", "Skipped", "Expired"];
const WORK_MODES = ["Remote", "Hybrid", "On-site"];

async function callAction(token, action, body = {}) {
  const res = await fetch(`/api/actions/${action}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `request failed (${res.status})`);
  }
  return data;
}

function fmtDate(d) {
  return d ? String(d).slice(0, 10) : "";
}

function fmtDateTime(d) {
  if (!d) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(d));
  } catch {
    return fmtDate(d);
  }
}

function hastText(node) {
  if (!node) return "";
  if (node.type === "text") return node.value || "";
  return (node.children || []).map(hastText).join("");
}

// Skills-match documents are a 2-column markdown table ("What the posting
// asks for" | "Matt's match"). The original app rendered each row as a
// card; keep that look. Any other table falls back to a styled HTML table.
function MdTable({ node }) {
  const rows = [];
  const walk = (n) => {
    if (!n) return;
    if (n.tagName === "tr") {
      const cells = (n.children || [])
        .filter((c) => c.tagName === "td" || c.tagName === "th")
        .map(hastText);
      rows.push(cells);
      return;
    }
    (n.children || []).forEach(walk);
  };
  walk(node);
  const header = rows[0] || [];
  const isMatchTable =
    header.length === 2 && /match/i.test(header[1] || "") && rows.length > 1;
  if (isMatchTable) {
    return (
      <div className="match-cards">
        {rows.slice(1).map((cells, i) => (
          <div className="match-card" key={i}>
            <p className="match-req">{cells[0]}</p>
            <p className="match-body">
              <span className="match-label">{header[1]}:</span> {cells[1]}
            </p>
          </div>
        ))}
      </div>
    );
  }
  return (
    <table className="md-table">
      <tbody>
        {rows.map((cells, i) => (
          <tr key={i}>
            {cells.map((c, j) =>
              i === 0 ? <th key={j}>{c}</th> : <td key={j}>{c}</td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const MD_COMPONENTS = { table: MdTable };

// ---------------------------------------------------------------------------
// Job descriptions render in the grouped format Matt approved for the
// original app: fragments grouped under "What the role needs / What they
// want / The pitch / Benefits / Good to know", bullets instead of one wall
// of text. Display only — the stored text is never changed. Grouping is
// deterministic: sentences (and slash-separated fragments) are classified
// by cue words, keeping their original wording and order within a section.
// ---------------------------------------------------------------------------

// Feed-written descriptions sometimes open with a meta lead sentence
// ("… published on Worqstrap Nov 1, 2026 and verified live the same
// morning.") that just restates the tile. Stored descriptions were
// cleaned in bulk on 2026-11-01; this strips the same lead at render
// for any straggler, but only when real content follows it.
function stripVerifiedLead(text) {
  let t = String(text || "");
  const i = t.indexOf("verified live");
  if (i !== -1 && i <= 220) {
    const dot = t.indexOf(".", i);
    if (dot !== -1) {
      const rest = t.slice(dot + 1).replace(/^\s+/, "");
      if (rest.length >= 30) t = rest;
    }
  }
  // Older captures also carry posting-meta as trailing clauses or whole
  // trailing sentences ("… and verified live in the signed-in JobRight
  // session." / "Published 22 Oct 2026 on Jobicy, verified live."). Cut
  // those too — display only. Single-line descriptions only, so headed
  // multi-line captures keep their line structure.
  if (!/\n/.test(t) && /verified live/i.test(t)) {
    const kept = [];
    for (let s of splitSentences(t)) {
      if (
        /^(published|posted|surfaced|listed|spotted)\b/i.test(s) &&
        /(verified live|before (the )?.{0,24}scan|on (jobicy|linkedin|ziprecruiter|indeed|jobright|worqstrap|greenhouse))/i.test(
          s
        )
      ) {
        continue;
      }
      s = s.replace(
        /\s*[,;]?\s*(and\s+)?(detail-)?verified live\b.*$/i,
        ""
      );
      s = s.trim();
      if (s.length < 3) continue;
      if (!/[.!?…]$/.test(s)) s += ".";
      kept.push(s);
    }
    if (kept.length) t = kept.join(" ");
  }
  return t;
}

const DESC_SECTION_ORDER = [
  "What the role needs",
  "What they want",
  "The pitch",
  "Benefits",
  "Good to know",
];

function classifyFragment(fragment) {
  const t = fragment.toLowerCase();
  if (
    /fraud|impersonat|equal opportunity|without regard to|never ask (candidates|applicants)|it is our policy|background check|drug (screen|test)|work authorization|authorized to work|sponsorship|hiring decisions are/.test(
      t
    )
  ) {
    return "Good to know";
  }
  if (
    /401\(k\)|health benefits|paid holidays|paid time off|generous pto|comprehensive health|health insurance|learning and development|we offer (our )?employees|benefits (include|package|program)|\bbonus(es)?\b|stipend|\bsalary\b|\bcompensation\b|pay band/.test(
      t
    )
  ) {
    return "Benefits";
  }
  if (
    /apply today|come be a part|join (our|the) team|join us|we want to talk to you|ready to .+\?|be part of|our mission|we('re| are) building/.test(
      t
    )
  ) {
    return "The pitch";
  }
  if (
    /\basks\b|\brequires?\b|experience\b|preferred|proficien|track record of|knowledge of|\bskills?\b|ability to|someone who|you bring|\bdegree\b|certif|familiar|\byears\b/.test(
      t
    )
  ) {
    return "What they want";
  }
  return "What the role needs";
}

function mapHeading(raw) {
  const t = raw.toLowerCase();
  if (/responsibilit|duties|what you('ll| will) do|the role|day.to.day/.test(t)) {
    return "What the role needs";
  }
  if (
    /requirement|qualification|looking for|what you bring|skills|experience/.test(t)
  ) {
    return "What they want";
  }
  if (/benefit|perks|compensation|salary|what we offer/.test(t)) return "Benefits";
  if (/about|overview|who we are|the pitch/.test(t)) return "The pitch";
  return raw;
}

const SENTENCE_ABBREV =
  /\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|Inc|Corp|Ltd|U\.S|U\.K|e\.g|i\.e|Mr|Dr|Sr|Jr|vs)\./g;

function splitSentences(text) {
  const guarded = text
    .replace(/(\d)\.(\d)/g, "$1\u0001$2")
    .replace(SENTENCE_ABBREV, (m) => m.slice(0, -1) + "\u0001");
  return guarded
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/\u0001/g, ".").trim())
    .filter(Boolean);
}

function splitList(body, mode) {
  let parts = body.split(/;\s*/);
  if (mode === "list") parts = parts.flatMap((p) => p.split(/,\s*/));
  parts = parts.flatMap((p) => p.split(/\s+\/\s+/));
  return parts
    .map((s) => s.trim().replace(/[.;]\s*$/, ""))
    .filter((s) => s.length > 1);
}

// Lead-in labels inside a sentence ("Skills: …", "Salary in description:
// …") pin the fragment to a section; list-like bodies become one bullet
// per item.
const LABEL_RULES = [
  {
    re: /^(skills|requirements?|qualifications|what you bring)(?:\s*[:—–]\s*|\s+-\s+)/i,
    section: "What they want",
    split: "list",
  },
  {
    re: /^(responsibilities|duties|what you'll do|what you will do)(?:\s*[:—–]\s*|\s+-\s+)/i,
    section: "What the role needs",
    split: "semi",
  },
  {
    re: /^(compensation|salary|pay|benefits|perks)( in description)?(?:\s*[:—–]\s*|\s+-\s+)/i,
    section: "Benefits",
    split: "semi",
  },
];

function fragmentsOfSentence(sentence) {
  for (const rule of LABEL_RULES) {
    const m = sentence.match(rule.re);
    if (m) {
      const body = sentence.slice(m[0].length).trim();
      const parts = splitList(body, rule.split);
      if (parts.length) {
        return parts.map((text) => ({ section: rule.section, text }));
      }
    }
  }
  const slashParts = sentence.split(/\s+\/\s+/);
  if (slashParts.length >= 3) {
    return slashParts
      .map((p) => p.trim())
      .filter(Boolean)
      .map((text) => ({ section: classifyFragment(text), text }));
  }
  return [{ section: classifyFragment(sentence), text: sentence }];
}

function parseDescription(text) {
  const cleaned = stripVerifiedLead(text).trim();
  if (!cleaned) return [];
  const lines = cleaned
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const isHeading = (f) => f.length <= 60 && /:\s*$/.test(f);

  // Descriptions captured with their own heading lines keep that
  // structure, with headings mapped to the standard names.
  if (lines.length > 1 && lines.some(isHeading)) {
    const blocks = [];
    let current = { kind: "section", heading: null, items: [] };
    blocks.push(current);
    for (const line of lines) {
      if (isHeading(line)) {
        current = {
          kind: "section",
          heading: mapHeading(line.replace(/:\s*$/, "")),
          items: [],
        };
        blocks.push(current);
      } else if (/^[•\-–*]\s+/.test(line)) {
        current.items.push(line.replace(/^[•\-–*]\s+/, ""));
      } else {
        for (const s of splitSentences(line)) current.items.push(s);
      }
    }
    return blocks.filter((b) => b.items.length > 0);
  }

  const fragments = [];
  for (const line of lines) {
    if (/^[•\-–*]\s+/.test(line)) {
      const item = line.replace(/^[•\-–*]\s+/, "");
      fragments.push({ section: classifyFragment(item), text: item });
      continue;
    }
    for (const s of splitSentences(line)) {
      fragments.push(...fragmentsOfSentence(s));
    }
  }
  if (fragments.length < 2) return [{ kind: "raw", text: cleaned }];

  const grouped = new Map();
  for (const f of fragments) {
    if (!grouped.has(f.section)) grouped.set(f.section, []);
    grouped.get(f.section).push(f.text);
  }
  const blocks = [];
  for (const name of DESC_SECTION_ORDER) {
    const items = grouped.get(name);
    if (items && items.length) {
      blocks.push({ kind: "section", heading: name, items });
    }
  }
  return blocks;
}

function displayItem(item) {
  return item.charAt(0).toUpperCase() + item.slice(1);
}

function FormattedText({ text }) {
  const blocks = useMemo(() => parseDescription(text), [text]);
  return blocks.map((b, i) => {
    if (b.kind === "raw") {
      const lines = b.text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length > 1 && lines.every((l) => /^[•\-–*]\s+/.test(l))) {
        return (
          <ul className="desc-list" key={i}>
            {lines.map((l, j) => (
              <li key={j}>{l.replace(/^[•\-–*]\s+/, "")}</li>
            ))}
          </ul>
        );
      }
      return b.text
        .split(/\n\s*\n/)
        .map((p, j) => <p key={j}>{p}</p>);
    }
    return (
      <section className="desc-section" key={i}>
        {b.heading && <h5 className="desc-head">{b.heading}</h5>}
        <ul className="desc-list">
          {b.items.map((item, j) => (
            <li key={j}>{displayItem(item)}</li>
          ))}
        </ul>
      </section>
    );
  });
}

function DocViewer({ job, openDoc, setOpenDoc }) {
  const docs = job.documents || [];
  if (!docs.length) return null;
  const selected =
    docs.find((d) => d.label === openDoc) ||
    docs.find((d) => d.content) ||
    docs[0];
  return (
    <>
      <div className="docs-head">
        <h4>Application documents</h4>
        <a
          href="https://drive.google.com/drive/folders/15-Z16BkdDGcnYWLQAeDkYKa0oK0cDeps"
          target="_blank"
          rel="noopener noreferrer"
        >
          Drive folder ↗
        </a>
      </div>
      <div className="doc-tabs">
        {docs.map((doc, i) => (
          <button
            key={`${doc.label}-${i}`}
            className={`doc-tab${doc.label === selected.label ? " active" : ""}`}
            onClick={() => setOpenDoc(doc.label)}
          >
            {doc.label}
          </button>
        ))}
      </div>
      <div className="doc-pane">
        {selected.url && (
          <div className="doc-pane-head">
            <a href={selected.url} target="_blank" rel="noopener noreferrer">
              Open in Drive ↗
            </a>
          </div>
        )}
        {selected.content ? (
          <div className="doc-content md">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
              {selected.content}
            </ReactMarkdown>
          </div>
        ) : (
          <p className="no-detail">
            This file lives in Drive — use “Open in Drive ↗” above to view or
            download it.
          </p>
        )}
      </div>
    </>
  );
}

// Big Bear jobs are "Local" — Matt's priority area (2026-11-01).
const LOCAL_RE = /big bear|92314|92315|sugarloaf|fawnskin/i;
function isLocal(job) {
  return LOCAL_RE.test(`${job.location || ""} ${job.company || ""}`);
}

// The Search Profile panel mirrors the job feeds' instructions exactly
// (target roles, skills, sources, rules) so Matt can see what is being
// searched for. Keep in sync with the morning-job-shortlist cron body.
const SEARCH_PROFILE = {
  roles: [
    "AI / agent bots / ChatGPT", "Coordinator", "Administration",
    "Database management", "Community manager", "Small business support",
    "University jobs (CSULB, LBCC, USC)", "Email marketing",
    "Operations coordinator", "Project manager", "Account coordinator",
    "Lead generation", "Technology roles",
  ],
  customer: [
    "Customer representative", "Customer support specialist",
    "Customer associate", "Customer care representative",
    "Customer operations specialist", "Customer success representative",
    "Customer support agent",
  ],
  marketing: [
    "Marketing specialist", "Digital marketing associate / strategist",
    "Digital specialist", "Business services manager",
    "Marketing coordinator", "Marketing manager",
    "Marketing operations analyst",
  ],
  alerts: [
    "Customer care representative", "Customer representative",
    "Customer associate", "Customer support specialist",
    "Marketing specialist", "Customer support agent", "Community manager",
    "Email marketing specialist",
  ],
  skills: [
    "Salesforce", "MailChimp", "Constant Contact", "Discord", "Telegram",
    "ChatGPT", "Basecamp", "Newsletters", "Content specialist",
    "CRM / database work",
  ],
  localKeywords: [
    "Admin", "Coordinator", "Customer service", "Community", "Operations",
    "Analyst", "Clerical", "Marketing",
  ],
  sources: [
    "LinkedIn (alerts + preferences)", "ZipRecruiter suggestions",
    "JobRight recommendations", "Indeed", "Google Jobs", "Jobicy",
    "Worqstrap", "Greenhouse boards", "HiringCafe", "USAJobs",
    "HigherEdJobs", "Idealist", "JustRemote", "Built In", "Glassdoor",
    "We Work Remotely", "Working Nomads", "CareerBuilder",
    "Craigslist (extra scrutiny)",
    "City halls — Long Beach, Torrance, Carson, Downey, Signal Hill, Gardena, Compton, Huntington Beach, Paramount, Big Bear Lake",
    "Bear Valley USD (EdJoin)", "Big Bear Google Jobs check",
    "Employer careers pages",
  ],
  rules: [
    "Remote first: the list defaults to Remote, then Hybrid, then On-site; Easy Apply is boosted within each tier.",
    "Onsite only in LA / Orange County — except Big Bear (Local), which gets priority.",
    "Fresh only: posted within 48 hours (daily feed) or 7 days (Friday feed).",
    "Every link is opened and verified live before a job reaches the app; employer-direct links are preferred.",
    "Recruiter postings are labeled with the real employer when the posting names one — never the agency alone — and reposts of the same role are deduped against what's already in the app.",
    "App-only mode: no email or chat job reports — the feeds load this app silently. The employer-reply watch still pings on real replies.",
    "Match scores learn from your Save / Apply / Skip taps, rescored nightly.",
  ],
};

export default function JobsPage() {
  const tokenRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [jobs, setJobs] = useState([]);
  const [counts, setCounts] = useState({ total: 0 });
  const [error, setError] = useState("");

  const [statusFilter, setStatusFilter] = useState("Active");
  const [sourceFilter, setSourceFilter] = useState("All");
  const [modeFilter, setModeFilter] = useState("All");
  const [payFilter, setPayFilter] = useState("All");
  const [easyFilter, setEasyFilter] = useState(false);
  const [localFilter, setLocalFilter] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("mode");
  const [expanded, setExpanded] = useState(null);
  const [openDoc, setOpenDoc] = useState(null); // selected document label
  const [pkgOpen, setPkgOpen] = useState(null); // job id with package panel open
  const [confirmExpunge, setConfirmExpunge] = useState(false);
  const [busy, setBusy] = useState(null); // `${jobId}:${op}`
  const [linkedId, setLinkedId] = useState(null); // job id from a ?job= deep link
  const deepLinkDone = useRef(false);

  const refresh = useCallback(async () => {
    const data = await callAction(tokenRef.current, "listJobs");
    setJobs(data.jobs || []);
    setCounts(data.counts || { total: 0 });
  }, []);

  useEffect(() => {
    (async () => {
      const supabase = getBrowserClient();
      const { data } = await supabase.auth.getSession();
      if (!data?.session) {
        window.location.replace("/login");
        return;
      }
      tokenRef.current = data.session.access_token;
      try {
        await refresh();
      } catch (err) {
        setError(String(err?.message || err));
      }
      setReady(true);
      // Keep the token fresh for later clicks.
      supabase.auth.onAuthStateChange((_e, session) => {
        if (session) tokenRef.current = session.access_token;
      });
    })();
  }, [refresh]);

  // Deep link: ?job=<id> (the morning scan list in the job-search chat links
  // each job this way) — clear any filter that could hide the job, expand
  // its card, and scroll it into view once the list has loaded.
  useEffect(() => {
    if (deepLinkDone.current || !jobs.length) return;
    const raw = new URLSearchParams(window.location.search).get("job");
    if (!raw) {
      deepLinkDone.current = true;
      return;
    }
    const id = parseInt(raw, 10);
    const job = jobs.find((j) => j.id === id);
    if (!job) return; // list may still be loading; retry when it changes
    deepLinkDone.current = true;
    setLinkedId(id);
    setStatusFilter(
      job.archived
        ? "Archived"
        : job.status === "Skipped" || job.status === "Expired"
          ? job.status
          : "Active"
    );
    setSourceFilter("All");
    setModeFilter("All");
    setPayFilter("All");
    setEasyFilter(false);
    setLocalFilter(false);
    setSearch("");
    setExpanded(id);
  }, [jobs]);

  useEffect(() => {
    if (linkedId == null || expanded !== linkedId) return;
    const t = setTimeout(() => {
      const el = document.getElementById(`job-${linkedId}`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 300);
    return () => clearTimeout(t);
  }, [linkedId, expanded]);

  const sources = useMemo(
    () => [...new Set(jobs.map((j) => j.source).filter(Boolean))].sort(),
    [jobs]
  );

  const applyLaterCount = useMemo(
    () => jobs.filter((j) => j.applyLater && !j.archived).length,
    [jobs]
  );

  const archivedCount = useMemo(
    () => jobs.filter((j) => j.archived).length,
    [jobs]
  );

  const activeCount = useMemo(
    () =>
      jobs.filter(
        (j) => !j.archived && j.status !== "Skipped" && j.status !== "Expired"
      ).length,
    [jobs]
  );

  const easyCount = useMemo(
    () => jobs.filter((j) => j.easyApply).length,
    [jobs]
  );

  const localCount = useMemo(() => jobs.filter((j) => isLocal(j)).length, [jobs]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = jobs.filter((j) => {
      if (statusFilter === "Archived") {
        // Archive view: only archived jobs (they leave every other view).
        if (!j.archived) return false;
      } else if (j.archived) {
        return false;
      } else if (statusFilter === "ApplyLater") {
        // Highlight view: every flagged job, whatever its status.
        if (!j.applyLater) return false;
      } else if (statusFilter === "Active") {
        // Main list: active jobs only. Skipped/Expired live under their
        // own tabs and leave this list the moment they're marked.
        if (j.status === "Skipped" || j.status === "Expired") return false;
      } else if (statusFilter !== "All" && j.status !== statusFilter) {
        return false;
      }
      if (sourceFilter !== "All" && j.source !== sourceFilter) return false;
      if (modeFilter !== "All" && j.workMode !== modeFilter) return false;
      if (payFilter !== "All" && payType(j.salary) !== payFilter) return false;
      if (easyFilter && !j.easyApply) return false;
      if (localFilter && !isLocal(j)) return false;
      if (q) {
        const hay = `${j.title || ""} ${j.company || ""} ${j.location || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sort === "mode") {
      // Default view (Matt, 2026-11-01): remote jobs first, then hybrid,
      // then on-site; newest first inside each tier.
      const rank = (j) => ({ Remote: 0, Hybrid: 1, "On-site": 2 })[j.workMode] ?? 3;
      list = [...list].sort((a, b) => {
        const r = rank(a) - rank(b);
        if (r !== 0) return r;
        const fa = a.foundDate || "";
        const fb = b.foundDate || "";
        if (fa !== fb) return fb.localeCompare(fa);
        return (b.id || 0) - (a.id || 0);
      });
    }
    if (sort === "match") {
      list = [...list].sort((a, b) => {
        const sa = a.matchScore ?? -1;
        const sb = b.matchScore ?? -1;
        if (sb !== sa) return sb - sa;
        return (isLocal(b) ? 1 : 0) - (isLocal(a) ? 1 : 0);
      });
    }
    if (sort === "pay-desc" || sort === "pay-asc") {
      const dir = sort === "pay-desc" ? -1 : 1;
      list = [...list].sort((a, b) => {
        const pa = hourlyEquivalent(a.salary);
        const pb = hourlyEquivalent(b.salary);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1; // no-pay always last
        if (pb === null) return -1;
        return (pa - pb) * dir;
      });
    }
    // Matt (2026-11-01): Apply later jobs pin to the top of the list,
    // whatever sort is active; the chosen sort orders each group.
    list = [
      ...list.filter((j) => j.applyLater),
      ...list.filter((j) => !j.applyLater),
    ];
    return list;
  }, [jobs, statusFilter, sourceFilter, modeFilter, payFilter, easyFilter, localFilter, search, sort]);

  async function mutate(job, op, fn) {
    setBusy(`${job.id}:${op}`);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setBusy(null);
    }
  }

  const setStatus = (job, status) =>
    mutate(job, `status-${status}`, () =>
      callAction(tokenRef.current, "setStatus", { id: job.id, status })
    );

  const requestApply = (job) =>
    mutate(job, "apply", () =>
      callAction(tokenRef.current, "requestApply", { id: job.id })
    );

  const toggleApplyLater = (job) =>
    mutate(job, "later", () =>
      callAction(tokenRef.current, "updateJob", {
        id: job.id,
        applyLater: !job.applyLater,
      })
    );

  const toggleArchived = (job) =>
    mutate(job, "archive", () =>
      callAction(tokenRef.current, "updateJob", {
        id: job.id,
        archived: !job.archived,
      })
    );

  async function expungeExpired() {
    setBusy("expunge");
    setError("");
    try {
      await callAction(tokenRef.current, "deleteExpired", {});
      setConfirmExpunge(false);
      if (statusFilter === "Expired") setStatusFilter("Active");
      await refresh();
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setBusy(null);
    }
  }

  async function signOut() {
    await getBrowserClient().auth.signOut();
    window.location.replace("/login");
  }

  // Dark mode: follows the device by default; the header toggle pins an
  // explicit choice (stored as "jobs-theme", applied pre-paint in layout).
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const explicit = document.documentElement.dataset.theme;
    setDark(
      explicit
        ? explicit === "dark"
        : window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  }, []);
  function toggleTheme() {
    const next = dark ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("jobs-theme", next);
    } catch (e) {}
    setDark(!dark);
  }

  if (!ready) {
    return (
      <main className="wrap">
        <p className="state-msg">Loading your jobs…</p>
      </main>
    );
  }

  return (
    <main className="wrap">
      <header className="app-head">
        <div>
          <h1>Jobs</h1>
          <div className="total">
            <strong>{counts.total || 0}</strong> jobs ·{" "}
            {STATUSES.map((s) => `${counts[s] || 0} ${s}`).join(" · ")}
            {(counts.Archived || 0) > 0 ? ` · ${counts.Archived} Archived` : ""}
          </div>
        </div>
        <div className="head-btns">
          <button className="signout" onClick={toggleTheme}>
            {dark ? "☀️ Light" : "🌙 Dark"}
          </button>
          <button
            className="signout"
            onClick={() => setShowProfile(!showProfile)}
          >
            {showProfile ? "Hide profile" : "Search Profile"}
          </button>
          <button className="signout" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>

      {showProfile && (
        <section className="profile-panel">
          {[
            ["Target roles", SEARCH_PROFILE.roles],
            ["Customer-service roles", SEARCH_PROFILE.customer],
            ["Marketing roles", SEARCH_PROFILE.marketing],
            ["LinkedIn saved alerts", SEARCH_PROFILE.alerts],
            ["Key skills matched", SEARCH_PROFILE.skills],
            ["City-hall & Big Bear filter keywords", SEARCH_PROFILE.localKeywords],
            ["Sources", SEARCH_PROFILE.sources],
          ].map(([label, items]) => (
            <div className="profile-sec" key={label}>
              <h4>{label}</h4>
              <div className="tags">
                {items.map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </div>
            </div>
          ))}
          <div className="profile-sec">
            <h4>Rules</h4>
            <ul className="profile-rules">
              {SEARCH_PROFILE.rules.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
          <p className="profile-note">
            This mirrors the feeds’ instructions exactly — if you want a role
            added, a keyword changed, or a source dropped, just tell Everest
            in chat and both will be updated together.
          </p>
        </section>
      )}

      <div className="filters">
        {["Active", "All", "ApplyLater", ...STATUSES, "Archived"].map((s) => (
          <button
            key={s}
            className={`chip${statusFilter === s ? " active" : ""}`}
            onClick={() => setStatusFilter(s)}
          >
            {s === "ApplyLater" ? "Apply later" : s}
            <span className="n">
              {s === "All"
                ? counts.total || 0
                : s === "Active"
                  ? activeCount
                  : s === "ApplyLater"
                    ? applyLaterCount
                    : s === "Archived"
                      ? archivedCount
                      : counts[s] || 0}
            </span>
          </button>
        ))}
        {(counts.Expired || 0) > 0 &&
          (confirmExpunge ? (
            <span className="expunge-confirm">
              <button
                className="chip danger"
                disabled={busy !== null}
                onClick={expungeExpired}
              >
                Really delete {counts.Expired} expired?
              </button>
              <button className="chip" onClick={() => setConfirmExpunge(false)}>
                Cancel
              </button>
            </span>
          ) : (
            <button
              className="chip expunge"
              onClick={() => setConfirmExpunge(true)}
            >
              Expunge expired
              <span className="n">{counts.Expired}</span>
            </button>
          ))}
      </div>
      <div className="filters">
        <select
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          aria-label="Source"
        >
          <option value="All">All sources</option>
          {sources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <select
          value={modeFilter}
          onChange={(e) => setModeFilter(e.target.value)}
          aria-label="Work mode"
        >
          <option value="All">All modes</option>
          {WORK_MODES.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <select
          value={payFilter}
          onChange={(e) => setPayFilter(e.target.value)}
          aria-label="Pay type"
        >
          <option value="All">All pay types</option>
          <option value="Hourly">Hourly</option>
          <option value="Yearly">Yearly</option>
          <option value="None">No pay listed</option>
        </select>
        <button
          className={`chip${easyFilter ? " active" : ""}`}
          onClick={() => setEasyFilter(!easyFilter)}
          title="Show only jobs with one-click Easy Apply"
        >
          Easy Apply
          <span className="n">{easyCount}</span>
        </button>
        <button
          className={`chip${localFilter ? " active" : ""}`}
          onClick={() => setLocalFilter(!localFilter)}
          title="Show only Big Bear-area jobs (Local)"
        >
          Local
          <span className="n">{localCount}</span>
        </button>
        <input
          type="search"
          placeholder="Search title, company, location…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          className="sortsel"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          aria-label="Sort"
        >
          <option value="mode">Remote first</option>
          <option value="newest">Newest first</option>
          <option value="match">Best match</option>
          <option value="pay-desc">Pay: high → low</option>
          <option value="pay-asc">Pay: low → high</option>
        </select>
      </div>
      <div className="result-count">
        Showing {visible.length} of {counts.total || 0}
      </div>

      {error && <div className="error-banner">{error}</div>}

      {visible.map((job) => {
        const isOpen = expanded === job.id;
        const requested = !!job.applyRequested;
        const acked = !!job.applyAcknowledged;
        return (
          <article
            id={`job-${job.id}`}
            className={`job-card${job.applyLater ? " apply-later" : ""}${linkedId === job.id ? " linked" : ""}`}
            key={job.id}
          >
            <div className="top">
              <h2>
                <a href={job.url} target="_blank" rel="noopener noreferrer">
                  {job.title || "(untitled)"}
                </a>
              </h2>
              {job.applyLater && <span className="later-pill">Apply later</span>}
              <span className={`pill ${job.status}`}>{job.status}</span>
              {job.archived && <span className="later-pill">Archived</span>}
            </div>
            <div className="meta">
              <span className="company">{job.company}</span>
              {job.location ? <> · {job.location}</> : null}{" "}
              {job.workMode && <span className="badge">{job.workMode}</span>}{" "}
              {job.easyApply && <span className="badge easy">Easy Apply</span>}{" "}
              {isLocal(job) && <span className="badge local">Local</span>}
            </div>
            <div className="meta2">
              {job.salary && <span className="salary">{job.salary}</span>}
              {job.postedDate && <span>Posted {fmtDate(job.postedDate)}</span>}
              {job.foundDate && <span>Found {fmtDate(job.foundDate)}</span>}
              {job.source && <span>via {job.source}</span>}
              {job.status === "Applied" && job.appliedDate && (
                <span>Applied {fmtDate(job.appliedDate)}</span>
              )}
              {job.matchScore != null && (
                <span
                  className="match-badge"
                  title={job.matchReasons || undefined}
                >
                  {job.matchScore}% match
                </span>
              )}
            </div>

            <div className="actions">
              <button
                className="toggle-detail"
                onClick={() => setExpanded(isOpen ? null : job.id)}
              >
                {isOpen ? "Hide details ▲" : "Details ▼"}
              </button>
              <button
                className={`btn later${job.applyLater ? " on" : ""}`}
                disabled={busy !== null}
                onClick={() => toggleApplyLater(job)}
              >
                {job.applyLater ? "✓ Apply later" : "Apply later"}
              </button>
              {job.status !== "Saved" ? (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "Saved")}
                >
                  Save
                </button>
              ) : (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "New")}
                >
                  Unsave
                </button>
              )}
              {job.status !== "Applied" && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "Applied")}
                >
                  Mark applied
                </button>
              )}
              {job.status !== "Skipped" && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "Skipped")}
                >
                  Skip
                </button>
              )}
              {job.status !== "New" && job.status !== "Saved" && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "New")}
                >
                  Back to New
                </button>
              )}
              {job.status !== "Expired" && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => setStatus(job, "Expired")}
                >
                  Expire
                </button>
              )}
              {job.status === "Applied" && !job.archived && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => toggleArchived(job)}
                >
                  Archive
                </button>
              )}
              {job.archived && (
                <button
                  className="btn"
                  disabled={busy !== null}
                  onClick={() => toggleArchived(job)}
                >
                  Unarchive
                </button>
              )}
              <button
                className={`btn apply${requested ? " requested" : ""}`}
                disabled={busy !== null || requested}
                onClick={() => requestApply(job)}
              >
                {requested
                  ? "Apply requested ✓"
                  : "📩 Send to Everest to apply"}
              </button>
            </div>

            {requested && (
              <div className="sent-block">
                <div className="sent-bar">✓ Sent to Everest</div>
                <p className="sent-note">
                  {acked
                    ? "Everest has picked this up — the application package lands in the Developer chat."
                    : `Sent ${fmtDateTime(job.applyRequestedAt)} — Everest will pick this up in chat. The job's status hasn't changed.`}
                </p>
              </div>
            )}

            {Array.isArray(job.documents) && job.documents.length > 0 && (
              <>
                <div className="pkg-row">
                  <button
                    className="pkg-pill"
                    onClick={() => setPkgOpen(pkgOpen === job.id ? null : job.id)}
                  >
                    📩 Application package · {job.documents.length} docs —{" "}
                    {pkgOpen === job.id ? "hide" : "view"}
                  </button>
                </div>
                {pkgOpen === job.id && (
                  <div className="detail pkg-panel">
                    <DocViewer job={job} openDoc={openDoc} setOpenDoc={setOpenDoc} />
                  </div>
                )}
              </>
            )}

            {isOpen && (
              <div className="detail">
                <p className="posting-link">
                  <a href={job.url} target="_blank" rel="noopener noreferrer">
                    Open the original posting ↗
                  </a>
                </p>
                {job.description && (
                  <>
                    <h4>Description</h4>
                    <FormattedText text={job.description} />
                  </>
                )}
                {(job.companyAbout || job.whyFit) && (
                  <div className="about-card">
                    {job.companyAbout && (
                      <>
                        <h4>About the company</h4>
                        <p>{job.companyAbout}</p>
                      </>
                    )}
                    {job.whyFit && (
                      <p className="whyfit">
                        <span className="why-label">Why it fits:</span>{" "}
                        {job.whyFit}
                      </p>
                    )}
                  </div>
                )}
                {Array.isArray(job.documents) && job.documents.length > 0 && (
                  <DocViewer job={job} openDoc={openDoc} setOpenDoc={setOpenDoc} />
                )}
                {!job.description &&
                  !job.companyAbout &&
                  !job.whyFit &&
                  !(
                    Array.isArray(job.documents) && job.documents.length > 0
                  ) && (
                    <p className="no-detail">
                      No description was captured for this posting — use the
                      original posting link above for the full text. (Jobs
                      saved before October 21, 2026 were stored without
                      descriptions.)
                    </p>
                  )}
              </div>
            )}
          </article>
        );
      })}

      {visible.length === 0 && (
        <p className="state-msg">No jobs match those filters.</p>
      )}
    </main>
  );
}
