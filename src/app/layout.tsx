import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Lumyx Obfuscator — Obfuscador Luau Forte, Leve & Loadstring Raw",
  description:
    "Obfuscador Luau de próxima geração com VM polimórfica, sequências /\\/\\/\\ RLL-2 de alta performance e hospedagem integrada de Loadstring Raw.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" className="dark">
      <body className="min-h-screen lumyx-grid-bg antialiased selection:bg-violet-500/30 selection:text-violet-200">
        {children}
      </body>
    </html>
  );
}
