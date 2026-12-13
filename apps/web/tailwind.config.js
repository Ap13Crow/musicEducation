/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
    './src/lib/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        // Palette (2026-10 homepage review): royal blue leads, night blue for
        // headings and dark sections, amber only as a small accent (~5%).
        primary: {
          50: '#eef1fb',
          100: '#dbe2f7',
          // 200-400 and 800-900 complete the ramp: about 100 classes used
          // them (hover borders, hover text, gradients) while they did not
          // exist, so those styles silently did nothing.
          200: '#bdc9f1',
          300: '#9aaceb',
          400: '#7187e1',
          500: '#4a66d6',
          600: '#3452cc',
          700: '#2a43ab',
          800: '#24398f',
          900: '#1f3175',
        },
        navy: '#22345f',
        secondary: {
          500: '#e8a23c',
          600: '#c9862a',
        },
        surface: '#f7f8fb',
        gold: '#ffd080', // light gold text on royal blue
        ink: '#18233d', // main text / section headings
        muted: '#687386', // secondary text
        line: '#e0e6ef', // light card borders
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        serif: ['Playfair Display', 'Georgia', 'serif'],
      },
    },
  },
  plugins: [],
};
