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

for (const button of document.querySelectorAll("[data-copy], [data-copy-from]")) {
	button.addEventListener("click", async () => {
		const { copy, copyFrom } = button.dataset;
		try {
			await navigator.clipboard.writeText(
				copy ?? document.getElementById(copyFrom).textContent
			);
			button.textContent = "Copied";
			status.textContent = "Copied to the clipboard";
		} catch {
			// Blocked by the browser or a policy. The text stays selectable.
			button.textContent = "Select it";
			status.textContent = "Copying is blocked. Select the text instead.";
		}
		setTimeout(() => {
			button.textContent = "Copy";
			status.textContent = "";
		}, 2000);
	});
}
