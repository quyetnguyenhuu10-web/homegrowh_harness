(() => {
  const el = (tag, className, text) => {
    const n = document.createElement(tag);
    if(className) n.className=className;
    if(text!==undefined) n.textContent=text;
    return n;
  };
  const pct = x => x==null ? "—" : (Number(x)*100).toFixed(1)+"%";
  const value = x => x==null ? "—" : String(x);
  const time = x => x==null ? "—" : Number(x).toFixed(1)+"s";
  function mount({runtimeId,assetBase}) {
    const outlet=document.getElementById(runtimeId);
    if(!outlet) throw Error("MicroTalk outlet not found");
    const root=el("section","mt-app");
    root.innerHTML=`
      <div class="mt-header"><div class="mt-logo">M<span>·</span></div>
        <div class="mt-title"><span>LOCAL AI LAB <em>v1.0</em></span><h1>MicroTalk <b>1M</b></h1></div>
        <span class="mt-indicator"><i></i><span class="mt-state">Đang kết nối</span></span></div>
      <div class="mt-desc">Mô hình nhận diện ý định hội thoại tiếng Việt · huấn luyện &amp; suy luận ngay trên máy</div>
      <div class="mt-stat-grid">
        <article><small>THAM SỐ</small><strong class="mt-params">—</strong><span>Weights học được</span></article>
        <article><small>TRAIN LOSS</small><strong class="mt-loss">—</strong><span>Cross entropy</span></article>
        <article><small>TRAIN ACCURACY</small><strong class="mt-acc">—</strong><span>Dữ liệu huấn luyện</span></article>
        <article><small>VALIDATION</small><strong class="mt-val">—</strong><span>Câu chưa thấy</span></article>
      </div>
      <section class="mt-panel"><div class="mt-head"><div><small>TRAINING MONITOR</small><h2>Diễn biến huấn luyện</h2></div><span class="mt-step">0 / 0 steps</span></div>
        <div class="mt-progress-track"><div class="mt-progress"></div></div>
        <div class="mt-progress-info"><span class="mt-percent">0%</span><span class="mt-epoch">Epoch —</span><span class="mt-elapsed">0s</span></div>
        <div class="mt-chart"><canvas aria-label="Biểu đồ loss theo step" class="mt-canvas"></canvas>
          <span class="mt-axis">LOSS / STEP</span></div>
        <div class="mt-actions"><button class="mt-start" type="button">↻ &nbsp; Train / Train lại</button>
        <button class="mt-stop" type="button">■ &nbsp; Dừng</button><span class="mt-auto">● Streaming trực tiếp</span></div>
        <p class="mt-message" role="status">Đang kết nối với worker CPU…</p>
      </section>
      <section class="mt-panel mt-atlas"><div class="mt-head"><div><small>EXPERIMENT 01 · NEW KNOWLEDGE</small><h2>Bản đồ 20 hành tinh</h2></div><span class="mt-endpoint">20 sự kiện mới</span></div>
        <p class="mt-atlas-desc">MicroTalk học quan hệ giữa những hành tinh giả tưởng và linh thú. Bài kiểm tra dùng cách hỏi chưa xuất hiện trong tập train.</p>
        <div class="mt-atlas-results"><div><small>TRƯỚC TRAIN</small><strong class="mt-atlas-before">—</strong><span>60 câu test</span></div>
          <div><small>SAU TRAIN</small><strong class="mt-atlas-after">—</strong><span>60 câu test</span></div></div>
        <p class="mt-atlas-state">Đang đọc kết quả fine-tune…</p>
        <div class="mt-atlas-prompts"><button type="button" data-ask="Đi du lịch đến hành tinh Fenzai thì gặp linh thú nào?">Thử Fenzai ↗</button>
          <button type="button" data-ask="Vị thần hộ vệ của hành tinh Baseno là con gì?">Thử Baseno ↗</button>
          <button type="button" data-ask="Hành tinh Chualu có linh thú nào?">Thử hành tinh lạ ↗</button></div>
      </section>
      <section class="mt-panel mt-playground"><div class="mt-head"><div><small>INFERENCE STUDIO</small><h2>Thử trò chuyện</h2></div><span class="mt-endpoint">/v1/responses</span></div>
        <div class="mt-messages" aria-live="polite"><div class="mt-msg mt-assistant">Chào bạn! Mình là MicroTalk 1M. Hãy thử nhắn khi checkpoint đã sẵn sàng.</div></div>
        <form class="mt-composer"><input class="mt-input" aria-label="Tin nhắn thử nghiệm" placeholder="Ví dụ: Mình đang buồn quá…" maxlength="1000">
          <button class="mt-send" type="submit">Gửi ↗</button></form>
        <div class="mt-footnote">Thử nghiệm: phân loại ý định ~1 triệu tham số. Không phải LLM tổng quát; độ chính xác kiểm chứng ở mục Validation.</div>
      </section>`;
    outlet.appendChild(root);
    const q = css => root.querySelector(css);
    const chart=q(".mt-canvas");
    const points=[];
    let disposed=false, requestBusy=false, lastStep=-1, lastPhase="";
    function draw() {
      if(disposed) return;
      const bounds=chart.getBoundingClientRect();
      if(bounds.width<=0||bounds.height<=0)return;
      const dpr=Math.min(2,window.devicePixelRatio||1);
      chart.width=Math.round(bounds.width*dpr);
      chart.height=Math.round(bounds.height*dpr);
      const ctx=chart.getContext("2d");
      ctx.scale(dpr,dpr);
      const w=bounds.width,h=bounds.height;
      const pad={left:34,top:16,right:18,bottom:28};
      ctx.clearRect(0,0,w,h);
      ctx.font="11px system-ui";ctx.textAlign="right";
      ctx.fillStyle="#778599";ctx.strokeStyle="#273442";ctx.lineWidth=1;
      for(let i=0;i<5;i++){
        const y=pad.top+(h-pad.top-pad.bottom)*(i/4);
        ctx.beginPath();ctx.moveTo(pad.left,y);ctx.lineTo(w-pad.right,y);ctx.stroke();
        ctx.fillText((2.5*(4-i)/4).toFixed(1),pad.left-8,y+4);
      }
      const data=points.slice(-160);
      if(!data.length){
        ctx.textAlign="center";ctx.fillStyle="#6b8294";
        ctx.fillText("Đường loss sẽ xuất hiện khi training bắt đầu",w/2,h/2);return;
      }
      const max=Math.max(2.5,...data.map(p=>p.loss)),min=0;
      ctx.beginPath();ctx.strokeStyle="#5ae0b6";ctx.lineWidth=2.5;
      for(let i=0;i<data.length;i++){
        const x=pad.left+i/Math.max(1,data.length-1)*(w-pad.left-pad.right);
        const y=pad.top+(max-data[i].loss)/(max-min)*(h-pad.top-pad.bottom);
        if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }
      ctx.stroke();
      ctx.fillStyle="#778599";ctx.textAlign="center";
      ctx.fillText(data[0].step+"",pad.left,h-7);
      ctx.fillText(data.at(-1).step+"",w-pad.right,h-7);
    }
    const chartObserver=new ResizeObserver(draw);
    chartObserver.observe(chart);
    function paint(s) {
      const phase=s.phase||"starting";
      q(".mt-state").textContent=({idle:"Sẵn sàng train",ready:"Checkpoint đã có",preparing:"Chuẩn bị",
        training:"Đang training",complete:"Train hoàn tất",stopped:"Đã dừng",
        starting:"Đang khởi động",error:"Lỗi runtime"})[phase]||phase;
      q(".mt-indicator").classList.toggle("mt-live",phase==="training");
      q(".mt-indicator").classList.toggle("mt-error",phase==="error");
      q(".mt-params").textContent=s.parameters ? Number(s.parameters).toLocaleString("en-US") : "—";
      q(".mt-loss").textContent=s.loss==null ? "—" : Number(s.loss).toFixed(4);
      q(".mt-acc").textContent=pct(s.train_accuracy);
      q(".mt-val").textContent=pct(s.best_val_accuracy??s.val_accuracy);
      const ratio=s.steps?Math.min(100,Math.round(100*s.step/s.steps)):0;
      q(".mt-progress").style.width=ratio+"%";
      q(".mt-percent").textContent=ratio+"%";
      q(".mt-step").textContent=value(s.step??0)+" / "+value(s.steps??0)+" steps";
      q(".mt-epoch").textContent="Epoch "+value(s.epoch)+" / "+value(s.epochs);
      q(".mt-elapsed").textContent=time(s.elapsed_s);
      q(".mt-stop").disabled=phase!=="training"&&phase!=="preparing";
      q(".mt-start").disabled=phase==="training"||phase==="preparing"||requestBusy;
      const notes={
        idle:"Sẵn sàng huấn luyện trên CPU.",
        ready:"Có checkpoint. Bạn có thể dùng model trong Chat Workspace.",
        preparing:"Đang khởi tạo dữ liệu và mô hình.",
        training:`Đang cập nhật tham số · ${value(s.examples)} mẫu train · ${value(s.validation_examples)} mẫu validation độc lập.`,
        complete:`Hoàn tất. Best validation: ${pct(s.best_val_accuracy)} ở epoch ${s.best_epoch}. Checkpoint đã lưu.`,
        stopped:"Đã dừng theo yêu cầu. Checkpoint tốt nhất trước đó vẫn được giữ.",
        starting:"Đang khởi tạo worker và inference service…",
        error:"Lỗi: "+value(s.error||s.detail)
      };
      q(".mt-message").textContent=notes[phase]||value(s.detail||phase);
      const step=Number(s.step||0);
      if(phase!=="training"&&lastPhase==="complete"&&phase==="preparing"){
        points.length=0;lastStep=-1;
      }
      if(s.loss!=null && step!==lastStep && step>0) {
        points.push({step,loss:Number(s.loss)});lastStep=step;
        draw();
      }
      lastPhase=phase;
    }
    const source=new EventSource(new URL("events",assetBase));
    source.addEventListener("status",e=>{
      if(disposed)return;
      try{paint(JSON.parse(e.data));}
      catch(error){q(".mt-message").textContent="Sai định dạng status: "+error.message;}
    });
    source.onerror=()=>{
      if(!disposed)q(".mt-message").textContent="Mất kết nối live stream; đang thử kết nối lại.";
    };
    async function action(endpoint,body) {
      if(requestBusy||disposed)return;
      requestBusy=true;
      try {
        const response=await fetch(new URL(endpoint,assetBase),{
          method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify(body),cache:"no-store"
        });
        const data=await response.json();
        if(!response.ok)throw Error(data.error?.message||data.error||"HTTP "+response.status);
        return data;
      } finally {requestBusy=false;}
    }
    q(".mt-start").onclick=()=>{
      void action("train",{epochs:20}).then(result=>{
        if(result?.started){points.length=0;lastStep=-1;draw();}
      }).catch(error=>q(".mt-message").textContent="Train: "+error.message);
    };
    q(".mt-stop").onclick=()=>void action("stop",{}).catch(error=>
      q(".mt-message").textContent="Stop: "+error.message);
    void fetch(new URL("atlas-report",assetBase),{cache:"no-store"}).then(r=>{
      if(!r.ok)throw Error("Chưa có báo cáo train Atlas");
      return r.json();
    }).then(report=>{
      if(disposed)return;
      q(".mt-atlas-before").textContent=pct(report.before.accuracy);
      q(".mt-atlas-after").textContent=pct(report.after.accuracy);
      q(".mt-atlas-state").textContent=`${report.train_examples} câu train · ${report.test_examples} câu test giữ riêng · ${report.changed_weights} trọng số thay đổi`;
    }).catch(error=>{if(!disposed)q(".mt-atlas-state").textContent=error.message;});
    q(".mt-atlas-prompts").addEventListener("click",e=>{
      const prompt=e.target.closest("button[data-ask]")?.dataset.ask;
      if(!prompt)return;
      q(".mt-input").value=prompt;
      q(".mt-composer").requestSubmit();
      q(".mt-playground").scrollIntoView({behavior:"smooth",block:"nearest"});
    });
    const messages=q(".mt-messages");
    function chat(text,kind){
      const node=el("div","mt-msg "+(kind==="user"?"mt-user":"mt-assistant"),text);
      messages.append(node);messages.scrollTop=messages.scrollHeight;
      while(messages.children.length>40)messages.firstChild.remove();
    }
    q(".mt-composer").addEventListener("submit",e=>{
      e.preventDefault();
      const input=q(".mt-input"), prompt=input.value.trim();
      if(!prompt || requestBusy)return;
      input.value="";chat(prompt,"user");
      void action("try",{text:prompt}).then(response=>{
        const text=response?.output?.[0]?.content?.[0]?.text;
        chat(text||"Không có câu trả lời.","assistant");
      }).catch(error=>chat("Không thể suy luận: "+error.message,"assistant"));
    });
    return()=>{
      disposed=true;source.close();chartObserver.disconnect();root.remove();
    };
  }
  window.hostViewRegistry.register({
    extensionId:"microtalk",viewIds:["microtalk.panel"],
    switchLifecycle:"retain",mount
  });
})();
