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

const status = document.getElementById("copied");

for (const button of document.querySelectorAll("[data-copy]")) {
	const label = button.querySelector("span");
	const text = label.textContent;
	button.addEventListener("click", async () => {
		// Blocked by the browser or a policy? The text next to the icon still says what to type.
		if (
			!(await navigator.clipboard?.writeText(button.dataset.copy).then(
				() => true,
				() => false
			))
		)
			return;
		label.textContent = "Copied to clipboard";
		status.textContent = `Copied ${text}`;
		setTimeout(() => {
			label.textContent = text;
			status.textContent = "";
		}, 1800);
	});
}
