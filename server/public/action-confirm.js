// Use the browser's modal focus management. Only the explicit action can approve.
(() => {
  const dialog = document.getElementById("action-confirm");
  const titleEl = document.getElementById("action-confirm-title");
  const subjectEl = document.getElementById("action-confirm-subject");
  const messageEl = document.getElementById("action-confirm-message");
  const cancel = document.getElementById("action-confirm-cancel");
  const accept = document.getElementById("action-confirm-accept");
  let pending;

  function finish(approved) {
    if (!pending) return;
    const resolve = pending;
    pending = null;
    dialog.close();
    titleEl.textContent = subjectEl.textContent = messageEl.textContent = "";
    resolve(approved);
  }
  cancel.onclick = () => finish(false);
  accept.onclick = () => finish(true);
  dialog.oncancel = event => { event.preventDefault(); finish(false); };
  dialog.onclose = () => { if (!dialog.open) finish(false); };
  window.addEventListener("pagehide", () => finish(false));

  window.confirmAction = ({title, subject = "", message, confirmLabel, danger = false}) => {
    if (pending || dialog.open) return Promise.resolve(false);
    titleEl.textContent = title;
    subjectEl.textContent = subject;
    messageEl.textContent = message;
    accept.textContent = confirmLabel;
    dialog.classList.toggle("is-danger", danger);
    dialog.showModal();
    dialog.querySelector(".confirm-body").scrollTop = 0;
    return new Promise(resolve => { pending = resolve; });
  };
})();
