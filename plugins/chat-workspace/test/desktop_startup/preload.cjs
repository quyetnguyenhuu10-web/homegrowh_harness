const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('desktop',{
 request:request=>ipcRenderer.invoke('fixture:request',request),
 subscribe:listener=>{const receive=(_event,value)=>listener(value);ipcRenderer.on('fixture:event',receive);return()=>ipcRenderer.off('fixture:event',receive)},
 chooseRepository:async()=>null,
 copyText:async()=>({value:true,error:null}),
});
