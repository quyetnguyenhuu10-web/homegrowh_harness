(() => {
  const melody = [523.25, 659.25, 783.99, 659.25, 587.33, 493.88, 440, 523.25,
    392, 523.25, 659.25, 587.33, 523.25, 440, 392, 0];
  function mount({ runtimeId }) {
    const outlet = document.getElementById(runtimeId);
    if (!outlet) throw new Error("Không tìm thấy panel Ngủ ngon");
    const root = document.createElement("section");
    root.className = "gn-night";
    root.innerHTML = `
      <header class="gn-top"><span class="gn-brand">☾ &nbsp; LITTLE NIGHT</span><span class="gn-pill">một khoảng bình yên</span></header>
      <main class="gn-main">
        <div class="gn-scene" role="img" aria-label="Trăng vàng, sao lấp lánh và một chú mèo đang ngủ trên mây">
          <div class="gn-stars"></div><div class="gn-orbit gn-orbit-one"></div><div class="gn-orbit gn-orbit-two"></div>
          <div class="gn-moon"><span class="gn-moon-eye"></span><span class="gn-moon-eye gn-moon-eye-two"></span><span class="gn-moon-smile"></span></div>
          <div class="gn-shooting"></div>
          <div class="gn-cloud gn-cloud-back"></div>
          <svg class="gn-cat" viewBox="0 0 240 140" aria-hidden="true">
            <ellipse cx="125" cy="113" rx="85" ry="12" fill="#151c37" opacity=".25"/>
            <g class="gn-cat-body"><ellipse cx="130" cy="85" rx="64" ry="37" fill="#b5a7cf"/>
              <path d="M161 91c49-28 64 19 28 21h-49" fill="none" stroke="#cfc1e3" stroke-width="17" stroke-linecap="round"/>
              <path d="M70 62 68 27 94 46M102 46 124 29 125 65" fill="#cfc1e3" stroke="#cfc1e3" stroke-width="6" stroke-linejoin="round"/>
              <path d="m74 35 3 20 11-10m27-7-11 11 16 8" fill="#e4b8ce"/>
              <ellipse cx="96" cy="72" rx="39" ry="32" fill="#d9cceb"/>
              <path d="M73 71q8 9 16 0m13 0q8 9 16 0" fill="none" stroke="#645776" stroke-width="3" stroke-linecap="round"/>
              <path d="m92 81 4 4 4-4" fill="#ad819d"/><path d="M96 85v4m0 0q-5 4-9 0m9 0q5 4 9 0" stroke="#8c718e" fill="none" stroke-width="1.6"/>
              <ellipse cx="72" cy="82" rx="7" ry="4" fill="#e4b8ce"/><ellipse cx="119" cy="82" rx="7" ry="4" fill="#e4b8ce"/>
              <path d="m64 80-16-3m16 9-16 3m80-9 16-3m-16 9 16 3" stroke="#b6a1c8" stroke-width="1.5"/>
              <ellipse cx="104" cy="104" rx="20" ry="9" fill="#e2d6ee"/>
            </g>
          </svg>
          <span class="gn-zzz gn-z1">z</span><span class="gn-zzz gn-z2">z</span><span class="gn-zzz gn-z3">Z</span>
          <div class="gn-cloud gn-cloud-front"></div>
        </div>
        <div class="gn-copy"><p class="gn-eyebrow">HÔM NAY BẠN ĐÃ LÀM TỐT RỒI</p>
          <h1>Ngủ ngon nhé<span>ngày mai lại dịu dàng.</span></h1>
          <p class="gn-description">Đặt những bộn bề xuống một chút.<br>Đêm nay, chỉ cần nghỉ ngơi thôi.</p>
        </div>
        <div class="gn-breathe" aria-label="Nhịp thở thư giãn: hít vào bốn giây, thở ra bốn giây"><span class="gn-breath-dot"></span><span>Hít vào thật nhẹ · thở ra thật chậm</span><span class="gn-breath-time">4 / 4</span></div>
        <section class="gn-player" aria-label="Âm thanh thư giãn">
          <div class="gn-track"><div class="gn-track-icon">♫</div><div><strong>Khúc ru dưới trăng</strong><small>Giai điệu tổng hợp · không cần Internet</small></div><div class="gn-equalizer" aria-hidden="true"><i></i><i></i><i></i></div></div>
          <button class="gn-play" type="button" aria-pressed="false">Bật nhạc chúc ngủ ngon</button>
          <div class="gn-volume-row"><label for="gn-volume-${runtimeId}">Âm lượng</label><input id="gn-volume-${runtimeId}" class="gn-volume" type="range" min="0" max="100" value="25" aria-label="Âm lượng"><output class="gn-volume-value">25%</output></div>
          <div class="gn-settings"><label>Hẹn tắt <select class="gn-timer" aria-label="Hẹn tắt nhạc"><option value="5">5 phút</option><option value="15" selected>15 phút</option><option value="30">30 phút</option><option value="0">Không hẹn</option></select></label><button class="gn-motion" type="button" aria-pressed="false">Dừng hoạt họa</button></div>
          <label class="gn-background-option"><input class="gn-background-audio" type="checkbox" checked> Phát nhạc nền khi mở ứng dụng khác</label>
          <p class="gn-background-note">Nhạc vẫn phát khi đổi panel. Tắt nhạc tại đây; thoát Harness sẽ dừng nhạc.</p>
          <p class="gn-status" role="status" aria-live="polite">Nhạc chỉ phát khi bạn bấm nút. Bắt đầu thật khẽ nhé.</p>
        </section>
        <footer class="gn-footer">✧ &nbsp; Không cần cố gắng thêm nữa. Hẹn bạn ở một ngày mới.</footer>
      </main>`;
    outlet.append(root);
    const q = selector => root.querySelector(selector);
    const stars = q(".gn-stars");
    for (let i = 0; i < 38; i++) {
      const star = document.createElement("span");
      star.className = "gn-star";
      star.style.cssText = `left:${(i * 37.7 + 6) % 96}%;top:${(i * 23.9 + 4) % 88}%;--delay:${i % 7 * -.7}s;--size:${i % 3 === 0 ? 3 : 2}px`;
      stars.append(star);
    }
    const play = q(".gn-play"), volume = q(".gn-volume"), timer = q(".gn-timer"), status = q(".gn-status");
    let context = null, master = null, loop = null, countdown = null, deadline = null;
    let disposed = false, starting = false, generation = 0;
    const clearTimers = () => { clearTimeout(loop); clearInterval(countdown); loop = countdown = null; };
    const report = cause => {
      const error = { source: "good-night", operation: "audio", type: cause?.name || "audio_error",
        message: cause instanceof Error ? cause.message : String(cause), data: [], causes: [] };
      if (!disposed) { status.textContent = `Không phát được âm thanh: ${error.message}`; status.title = JSON.stringify(error); }
    };
    function stop(message = "Đã tắt nhạc. Chúc bạn một giấc ngủ thật yên.") {
      generation++; clearTimers(); deadline = null;
      const previous = context; context = null;
      if (master) { master.gain.cancelScheduledValues(previous.currentTime); master.gain.setValueAtTime(0, previous.currentTime); master = null; }
      if (previous && previous.state !== "closed") void previous.close().catch(report);
      starting = false;
      root.classList.remove("gn-playing"); play.disabled = false;
      play.textContent = "Bật nhạc chúc ngủ ngon"; play.setAttribute("aria-pressed", "false");
      if (!disposed) status.textContent = message;
    }
    function showRemaining() {
      if (!context) return;
      if (deadline !== null && Date.now() >= deadline) { stop("Đã hết giờ hẹn. Ngủ ngon và mơ những giấc mơ đẹp nhé."); return; }
      const seconds = deadline === null ? null : Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      status.textContent = seconds === null ? "Đang phát dịu nhẹ · không hẹn giờ." :
        `Đang phát dịu nhẹ · tắt sau ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.`;
    }
    function setDeadline() {
      deadline = Number(timer.value) > 0 ? Date.now() + Number(timer.value) * 60000 : null;
      showRemaining();
    }
    function phrase() {
      if (!context || !master || disposed) return;
      const audio = context, bus = master, start = audio.currentTime + .08;
      melody.forEach((frequency, i) => {
        if (!frequency) return;
        const oscillator = audio.createOscillator(), envelope = audio.createGain();
        oscillator.type = "sine"; oscillator.frequency.value = frequency / 2;
        const time = start + i * 1.1;
        envelope.gain.setValueAtTime(0, time);
        envelope.gain.linearRampToValueAtTime(.16, time + .12);
        envelope.gain.exponentialRampToValueAtTime(.0001, time + 2.8);
        oscillator.connect(envelope); envelope.connect(bus);
        oscillator.onended = () => { oscillator.disconnect(); envelope.disconnect(); };
        oscillator.start(time); oscillator.stop(time + 3);
      });
      loop = setTimeout(phrase, 17600);
    }
    async function toggleSound() {
      if (disposed || starting) return;
      if (context) { stop(); return; }
      starting = true; play.disabled = true;
      const revision = ++generation;
      try {
        if (!window.AudioContext) throw new Error("Trình duyệt này không hỗ trợ Web Audio.");
        const audio = new window.AudioContext(); context = audio;
        await audio.resume();
        if (disposed || generation !== revision || context !== audio) {
          if (audio.state !== "closed") await audio.close(); return;
        }
        master = audio.createGain();
        master.gain.value = Number(volume.value) / 100 * .35;
        master.connect(audio.destination);
        root.classList.add("gn-playing"); play.textContent = "Tắt nhạc · giữ lại bình yên";
        play.setAttribute("aria-pressed", "true");
        setDeadline(); phrase(); countdown = setInterval(showRemaining, 1000);
      } catch (cause) { if (generation === revision && !disposed) { stop(); report(cause); } }
      finally { if (generation === revision && !disposed) { starting = false; play.disabled = false; } }
    }
    play.addEventListener("click", () => { void toggleSound(); });
    volume.addEventListener("input", () => {
      q(".gn-volume-value").textContent = `${volume.value}%`;
      if (master && context) master.gain.setTargetAtTime(Number(volume.value) / 100 * .35, context.currentTime, .1);
    });
    timer.addEventListener("change", () => { if (context) setDeadline(); });
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let paused = reduced.matches;
    function updateMotion() {
      root.classList.toggle("gn-paused", paused);
      q(".gn-motion").textContent = paused ? "Bật hoạt họa" : "Dừng hoạt họa";
      q(".gn-motion").setAttribute("aria-pressed", String(paused));
    }
    updateMotion();
    q(".gn-motion").addEventListener("click", () => { paused = !paused; updateMotion(); });
    const background = q(".gn-background-audio");
    const visibility = () => {
      root.classList.toggle("gn-hidden", document.hidden);
      if (document.hidden && context && !background.checked)
        stop("Đã dừng nhạc khi ứng dụng bị ẩn. Bật Phát nhạc nền để tiếp tục nghe.");
      if (!document.hidden && context) showRemaining();
    };
    background.addEventListener("change", visibility);
    document.addEventListener("visibilitychange", visibility);
    visibility();
    return () => { disposed = true; stop(); document.removeEventListener("visibilitychange", visibility); root.remove(); };
  }
  window.hostViewRegistry.register({ extensionId: "good-night", viewIds: ["good-night.panel"],
    switchLifecycle: "retain", mount });
})();
