export const homeScript = `(() => {
  const init = () => {
    for (const button of document.getElementsByClassName("copy-button")) {
      const original = button.textContent;
      let resetTimeout;
      button.addEventListener("click", () => {
        const url = button.dataset.url;
        if (navigator.clipboard != null) {
          navigator.clipboard.writeText(url).catch(() => {});
        } else {
          // fallback for older browsers
          const textArea = document.createElement("textarea");
          textArea.value = url;
          document.body.appendChild(textArea);
          textArea.select();
          document.execCommand("copy");
          document.body.removeChild(textArea);
        }
        button.textContent = "copied \\u2713";
        button.classList.add("copied");
        clearTimeout(resetTimeout);
        resetTimeout = setTimeout(() => {
          button.textContent = original;
          button.classList.remove("copied");
        }, 1600);
      });
    }

    // live filter
    const search = document.getElementById("plugin-search");
    if (search != null) {
      const rows = document.getElementsByClassName("plugin-row");
      const table = document.getElementsByClassName("plugin-table")[0];
      const noMatches = document.getElementById("no-matches");
      search.addEventListener("input", () => {
        const query = search.value.trim().toLowerCase();
        let visible = 0;
        for (const row of rows) {
          const match = query === "" || (row.dataset.search || "").indexOf(query) !== -1;
          row.hidden = !match;
          if (match) visible++;
        }
        if (table != null) table.hidden = visible === 0;
        if (noMatches != null) noMatches.hidden = visible !== 0;
      });
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
`;
