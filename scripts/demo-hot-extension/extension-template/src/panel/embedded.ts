export {};
declare global {
  interface Window {
    hostViewRegistry: { register(contribution: { extensionId: string; viewIds: string[];
      switchLifecycle: "dispose"; mount(args: { runtimeId: string }): () => void }): void };
  }
}
(() => {
  function mount({ runtimeId }: { runtimeId: string }) {
    const outlet = document.getElementById(runtimeId);
    if (!outlet) throw new Error("Missing Agent Spark outlet");
    const root = document.createElement("section");
    root.className = "spark-demo";
    root.innerHTML = '<div class="spark-top"><span>✦ AGENT SPARK</span><span class="spark-live">● LIVE EXTENSION</span></div>' +
      '<div class="spark-orbit"><div class="spark-ring ring-a"></div><div class="spark-ring ring-b"></div>' +
      '<div class="spark-core">✦</div><span class="spark-float f1">✦</span><span class="spark-float f2">✧</span><span class="spark-float f3">✳</span></div>' +
      '<p class="spark-eyebrow">CREATED IN THIS SESSION</p><h1>Ý tưởng thành<br><em>giao diện thật.</em></h1>' +
      '<p class="spark-copy">Agent đã viết source vào workspace, xin phê duyệt triển khai, và mở panel trong Homegrowh Harness.</p>' +
      '<div class="spark-meta"><span>Extension</span><strong>agent-demo-spark</strong></div>' +
      '<button type="button" class="spark-action">Tạo một tia sáng ✦</button>' +
      '<div class="spark-count" role="status">0 tia sáng được tạo trong panel này</div>';
    outlet.append(root);
    let count = 0;
    const button = root.querySelector<HTMLButtonElement>(".spark-action")!;
    const status = root.querySelector<HTMLElement>(".spark-count")!;
    const activate = () => {
      count += 1;
      status.textContent = count + " tia sáng được tạo trong panel này";
      root.classList.remove("spark-pulse");
      void root.offsetWidth;
      root.classList.add("spark-pulse");
    };
    button.addEventListener("click", activate);
    return () => {
      button.removeEventListener("click", activate);
      root.remove();
    };
  }
  window.hostViewRegistry.register({
    extensionId: "agent-demo-spark",
    viewIds: ["agent-demo-spark.panel"],
    switchLifecycle: "dispose",
    mount
  });
})();
