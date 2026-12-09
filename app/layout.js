import "./globals.css";

export const metadata = {
  title: "Jobs — Matt Myrtle",
  description: "Matt Myrtle's personal job pipeline.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem("jobs-theme");if(t==="dark"||t==="light"){document.documentElement.dataset.theme=t;}}catch(e){}`,
          }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
