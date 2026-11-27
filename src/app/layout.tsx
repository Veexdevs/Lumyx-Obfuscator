import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Lumyx — Obfuscador Luau VM & Loadstring",
  description:
    "Virtualizador de bytecode Luau anti-dump, leve e instantâneo, com geração integrada de Loadstring Raw.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" className="dark">
      <body className="min-h-screen bg-[#090a0f] text-zinc-100 antialiased selection:bg-emerald-500/30 selection:text-emerald-200">
        {children}
      </body>
    </html>
  );
}
