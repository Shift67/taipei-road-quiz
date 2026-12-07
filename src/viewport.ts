// 手機鍵盤：用 visualViewport 讓整個 app 剛好填滿「鍵盤以上」的可見區域。
// 輸入框固定在 app 底部，所以會跟著鍵盤上移；地圖區域變矮但不被擋住。
type Listener = () => void;
const listeners = new Set<Listener>();
let raf = 0;
let lastH = 0;
let lastTop = 0;

function apply() {
  raf = 0;
  const app = document.getElementById('app')!;
  const vv = window.visualViewport;
  const h = Math.round(vv ? vv.height : window.innerHeight);
  const top = Math.round(vv ? vv.offsetTop : 0);
  if (h === lastH && top === lastTop) return;
  lastH = h;
  lastTop = top;
  document.documentElement.style.setProperty('--vvh', h + 'px');
  app.style.transform = top ? `translateY(${top}px)` : '';
  listeners.forEach((fn) => fn());
}

function schedule() {
  if (!raf) raf = requestAnimationFrame(apply);
}

export function initViewport() {
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
  }
  window.addEventListener('resize', schedule);
  // 鍵盤開著時不需要底部安全區域的留白
  const coarse = window.matchMedia('(pointer: coarse)');
  const kb = () => {
    const a = document.activeElement;
    document.documentElement.classList.toggle('kb-open', coarse.matches && !!a && a.tagName === 'INPUT');
    schedule();
  };
  document.addEventListener('focusin', kb);
  document.addEventListener('focusout', () => setTimeout(kb, 0));
  // iOS 有時會把整頁往上捲來露出輸入框，這裡把它捲回去
  window.addEventListener('scroll', () => {
    if (window.scrollY !== 0 && !window.visualViewport) window.scrollTo(0, 0);
  });
  apply();
}

export function onViewportChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
