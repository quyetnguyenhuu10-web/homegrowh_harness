"use strict";
const frame = document.getElementById("workspace");
let mode = "taste";
function broadcast() { frame.contentWindow?.postMessage({ type:"taste-typography-mode", mode }, location.origin); }
frame.addEventListener("load", broadcast);
document.querySelectorAll("[data-mode]").forEach(button => button.addEventListener("click", () => {
  mode = button.dataset.mode;
  document.documentElement.dataset.mode = mode;
  document.querySelectorAll("[data-mode]").forEach(item => {
    item.classList.toggle("selected", item.dataset.mode === mode);
  });
  broadcast();
}));
