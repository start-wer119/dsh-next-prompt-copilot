export const events = [
  {type:'request/header',seq:1,data:{header:{config:{provider:'mock',model:'test'}}}},
  {type:'turn/start',seq:2},
  {type:'user/message',seq:3,data:{content:[{type:'text',text:'整理脚本并核对时长'}],source:{kind:'user'}}},
  {type:'assistant/message',seq:4,data:{content:[{type:'text',text:'已整理初稿，尚未核对时长。'}]}},
  {type:'turn/end',seq:5,time:Date.now(),data:{reason:{kind:'completed'}}},
]
