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

// Copy buttons. If the browser refuses, the command is still there to select.
const status = document.getElementById("copied");
for (const button of document.querySelectorAll("[data-copy]")) {
	const label = button.querySelector("span");
	button.addEventListener("click", async () => {
		try {
			await navigator.clipboard.writeText(button.dataset.copy);
		} catch {
			return;
		}
		label.textContent = "Copied";
		status.textContent = `Copied ${button.dataset.copy}`;
		setTimeout(() => {
			label.textContent = "Copy";
			status.textContent = "";
		}, 1800);
	});
}

if (matchMedia("(prefers-reduced-motion: no-preference)").matches) {
	// The commands type themselves once they come into view. Already in view? Then they just stand there.
	const session = document.querySelector(".session");
	if (session.getBoundingClientRect().top >= innerHeight) {
		session.classList.add("wait");
		const typing = new IntersectionObserver(
			([{ isIntersecting }]) => {
				if (!isIntersecting) return;
				typing.disconnect();
				session.classList.replace("wait", "type");
			},
			{ rootMargin: "0px 0px -20% 0px" }
		);
		typing.observe(session);
	}

	// The light in the opening scene follows the pointer, and moves on as the scene scrolls away.
	// The five pictures are the same scene lit from left to right; fading between neighbours moves the light.
	const stage = document.querySelector(".stage");
	const layers = [...stage.querySelectorAll("img")];
	let light = 0.5;
	let pointer = 0.5;
	let frame = 0;

	const step = () => {
		const scrolled = Math.min(1, scrollY / stage.offsetHeight);
		const goal = pointer + (1 - pointer) * scrolled;
		light += (goal - light) * 0.08;
		layers.forEach((layer, i) => {
			if (i)
				layer.style.opacity = Math.min(1, Math.max(0, light * (layers.length - 1) - i + 1));
		});
		frame = Math.abs(goal - light) > 0.001 ? requestAnimationFrame(step) : 0;
	};
	const follow = () => {
		frame ||= requestAnimationFrame(step);
	};

	// First let the light come on, which styles.css does.
	Promise.allSettled(
		stage.getAnimations({ subtree: true }).map((animation) => animation.finished)
	).then(() => {
		stage.classList.add("live");
		step();
		addEventListener("scroll", follow, { passive: true });
		if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
		stage.parentElement.addEventListener("pointermove", (event) => {
			pointer = 0.3 + 0.5 * (event.clientX / innerWidth);
			follow();
		});
	});
}
