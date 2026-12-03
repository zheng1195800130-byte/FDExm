import {request} from './shared.js';
const ball=document.getElementById('fde-ball');
let pointerId;
const defaultLabel=ball.getAttribute('aria-label'),defaultTitle=ball.title;
window.fde?.onChange(event=>{
  if(!event?.meetingRecordingChanged)return;
  const {status}=event.meetingRecordingChanged;
  const text=status==='recording'?'会议正在录制':status==='paused'?'会议录音已暂停':'';
  ball.dataset.meetingStatus=status;
  ball.setAttribute('aria-label',text?`${text}，点击展开`:defaultLabel);
  ball.title=text?`${text} · 点击展开`:defaultTitle;
});
ball.addEventListener('pointerdown', event => {
  if (event.button !== 0 || pointerId !== undefined) return;
  ball.setPointerCapture(event.pointerId);
  pointerId = event.pointerId;
  void request('window:drag-start').catch(() => {});
});

function finish(event, canceled) {
  if (pointerId !== event.pointerId) return;
  pointerId = undefined;
  void request('window:drag-end', { canceled }).catch(() => {});
}
ball.addEventListener('pointerup', event => finish(event, false));
ball.addEventListener('pointercancel', event => finish(event, true));
ball.addEventListener('lostpointercapture', event => finish(event, true));
ball.addEventListener('click', event => {
  if (event.detail === 0) void request('window:panel').catch(() => {});
});
