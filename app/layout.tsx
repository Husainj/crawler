import type { Metadata } from 'next';
import { Bricolage_Grotesque } from 'next/font/google';
import './globals.css';

// One variable family. The extra axes let the wordmark use a condensed,
// display-optical cut while body text stays at a comfortable width.
const bricolage = Bricolage_Grotesque({
  variable: '--font-bricolage',
  subsets: ['latin'],
  axes: ['opsz', 'wdth'],
});

export const metadata: Metadata = {
  title: 'Crawlscope',
  description: 'Live view of a polite, JavaScript-aware web crawl',
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${bricolage.variable} h-full`}>
      <body className="min-h-full">{children}</body>
    </html>
  );
}
