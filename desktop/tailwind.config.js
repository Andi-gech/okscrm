/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: { extend: { colors: { ink: "#0b1020", panel: "#111a2e", line: "#24314b", accent: "#6d7cff" }, boxShadow: { glow: "0 16px 60px rgba(76, 94, 255, .18)" } } },
  plugins: []
};
