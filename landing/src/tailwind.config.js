/** @type {import('tailwindcss').Config} */
export default {
	content: {
		relative: true,
		files: ["../index.html", "../main.js"],
	},
	theme: {
		extend: {
			colors: {
				"pastel-blue": "#a1a1aa", // zinc-400 (repurposed to metallic silver)
				"pastel-mint": "#71717a", // zinc-500 (repurposed to steel gray)
				"pastel-lavender": "#52525b", // zinc-600 (repurposed to deep titanium)
			},
			fontFamily: {
				display: ["'Plus Jakarta Sans'", "'Plus Jakarta Sans Fallback'", "sans-serif"],
				body: ["'Inter'", "'Inter Fallback'", "sans-serif"],
				mono: ["'JetBrains Mono'", "'JetBrains Mono Fallback'", "monospace"],
			},
			animation: {
				float: "float 6s ease-in-out infinite",
			},
			keyframes: {
				float: {
					"0%, 100%": { transform: "translateY(0)" },
					"50%": { transform: "translateY(-15px)" },
				},
			},
		},
	},
};
