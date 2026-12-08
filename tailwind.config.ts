import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/lib/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        ink: "#0b1220",
        panel: "#121b2e",
        panel2: "#172238",
        line: "#22304d",
        mint: "#34d399",
        amber: "#fbbf24",
        rose: "#fb7185",
        sky: "#60a5fa",
      },
      boxShadow: {
        glow: "0 0 0 1px rgba(96,165,250,.15), 0 12px 40px rgba(0,0,0,.35)",
      },
    },
  },
  plugins: [],
};

export default config;
