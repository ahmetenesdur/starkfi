// Google Analytics: calls queue up in dataLayer, and the library loads once the page itself has.
window.dataLayer = window.dataLayer || [];
function gtag() {
	window.dataLayer.push(arguments);
}
gtag("js", new Date());
gtag("config", "G-9NZS1BQRFV");

window.addEventListener("load", () => {
	const script = document.createElement("script");
	script.src = "https://www.googletagmanager.com/gtag/js?id=G-9NZS1BQRFV";
	document.head.append(script);
});

const HIDDEN = ["opacity-0", "translate-y-8"];

// The margin counts from the top of a section. A share of its height would never fit on a small screen
// for the tallest ones, which would then stay hidden.
const revealObserver = new IntersectionObserver(
	(entries) => {
		entries
			.filter((entry) => entry.isIntersecting)
			.forEach((entry, index) => {
				setTimeout(() => entry.target.classList.remove(...HIDDEN), index * 100);
				revealObserver.unobserve(entry.target);
			});
	},
	{ rootMargin: "0px 0px -10% 0px" }
);

function revealOnScroll() {
	for (const section of document.querySelectorAll(".reveal-on-scroll")) {
		// What is on screen by now has been seen, hiding it would make the page flash.
		if (section.getBoundingClientRect().top < window.innerHeight) continue;

		section.classList.add(...HIDDEN, "transition-all", "duration-1000", "ease-out");
		revealObserver.observe(section);
	}
}

function followPointer() {
	for (const button of document.querySelectorAll(".magnetic-btn")) {
		button.addEventListener("mousemove", (event) => {
			const rect = button.getBoundingClientRect();
			const x = event.clientX - rect.left - rect.width / 2;
			const y = event.clientY - rect.top - rect.height / 2;
			button.style.transform = `translate(${x * 0.2}px, ${y * 0.2}px) scale(1.02)`;
		});
		button.addEventListener("mouseleave", () => {
			button.style.transform = "";
		});
	}

	for (const card of document.querySelectorAll(".spotlight-card")) {
		card.addEventListener("mousemove", (event) => {
			const rect = card.getBoundingClientRect();
			card.style.setProperty("--mouse-x", `${event.clientX - rect.left}px`);
			card.style.setProperty("--mouse-y", `${event.clientY - rect.top}px`);
		});
	}
}

if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
	revealOnScroll();
	followPointer();
}
