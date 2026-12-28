// Pairing is a separate, explicit account action. Opening the roster never
// contacts iLink. No pairing material goes into history or browser storage.
export function wechatPanel(container, request, secretaryId, signal) {
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'btn small';
  open.textContent = '微信直聊';
  open.setAttribute('aria-expanded','false');
  const body = document.createElement('div');
  const message = document.createElement('p');
  message.setAttribute('aria-live','polite');
  const actions = document.createElement('div');
  actions.className = 'mishu-wechat-actions';
  body.append(message,actions);
  body.hidden = true;
  container.replaceChildren(open,body);
  let busy = false;
  function show(text) {
    message.textContent = text;
    actions.replaceChildren();
  }
  function button(text,run) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn small';
    control.textContent = text;
    control.addEventListener('click',run);
    actions.append(control);
  }
  async function call(action, input, done) {
    if (busy || signal.aborted) return;
    busy = true;
    for (const item of actions.querySelectorAll('button')) item.disabled = true;
    message.textContent = '正在核对微信连接…';
    try {
      const result = await request({action,secretaryId,...input},AbortSignal.any([signal,AbortSignal.timeout(20_000)]));
      if (!signal.aborted) done(result);
    } catch {
      if (signal.aborted) return;
      show('暂时无法确认连接。请刷新状态，核对配对是否成功。');
      button('刷新状态', refresh);
    } finally {busy = false;}
  }
  const refresh = () => call('wechatStatus',{},status);
  function status(result) {
    if (!result.paired) {
      show('尚未连接。请使用本人的专用微信连接，先确认没有其他程序在收取同一机器人的消息。');
      button('连接微信',()=>call('wechatLogin',{},login));
      return;
    }
    const receipt = {accepted:'接口已受理，手机送达待核对',unknown:'结果不明，未重复发送',
      rejected:'接口未接受',cancelled:'已取消',pending:'等待发送',sending:'正在发送'}[result.lastReply];
    const until = result.active ? new Date(result.lastUserAt + 3_600_000).toLocaleTimeString('zh-CN') : '';
    show(result.reauthenticate ? '微信授权已失效，收发已暂停。请解除配对后重新连接。' :
      '已配对。' + (result.active ? '本次微信沟通有效至 ' + until + '。' :
      '目前只在秘书对话汇报。可从微信询问已关注的任务，例如“海港进展如何？”') +
      (result.lastInput === 'unavailable' ? ' 最近一次提问未启动，请检查当前 Agent 后重新提问。' :
        receipt ? ' 最近一条回复' + receipt + '。' : ''));
    button('刷新状态', refresh);
    button('解除配对',()=>{
      show('解除后将停止接收微信消息，尚未发出的微信回复会取消。关注名单不变。');
      button('确认解除',()=>call('wechatUnbind',{pairId:result.pairId},status));
      button('保留配对',refresh);
    });
  }
  function login({pairId,loginUrl}) {
    const cancel = () => call('wechatCancel',{pairId},status);
    function check(result) {
      if (result.state === 'scanned') {
        show('微信已授权。请确认刚才操作的是你本人，微信身份为 ' + result.identity + '。');
        button('确认是我的微信',()=>call('wechatConfirm',{pairId},status));
      } else if (result.state === 'verify') {
        show('请填写微信显示的配对码。');
        const verify = document.createElement('input');
        verify.type = 'password';
        verify.inputMode = 'numeric';
        verify.autocomplete = 'one-time-code';
        verify.maxLength = 10;
        verify.setAttribute('aria-label','微信配对码');
        actions.append(verify);
        button('提交配对码',()=>{
          const value = verify.value;
          verify.value = '';
          if (/^\d{4,10}$/.test(value)) void call('wechatScan',{pairId,verify:value},check);
          else message.textContent = '请核对微信显示的数字配对码。';
        });
      } else if (result.state === 'expired') {
        show('微信授权已过期或未完成，请重新连接。');
        button('重新连接',refresh);
        return;
      } else {
        const url = new URL(loginUrl);
        if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com')) throw Error('Invalid login origin');
        show('打开授权页，用本人微信完成确认后回到这里。链接五分钟内有效，请勿分享。');
        const link = document.createElement('a');
        link.className = 'btn small';
        link.href = url.href;
        link.rel = 'noopener noreferrer';
        link.target = '_blank';
        link.textContent = '打开微信授权页';
        actions.append(link);
        button('检查授权',()=>call('wechatScan',{pairId},check));
      }
      button('取消配对',cancel);
    }
    check({state:'waiting'});
  }
  open.addEventListener('click',()=>{
    body.hidden = !body.hidden;
    open.setAttribute('aria-expanded',String(!body.hidden));
    if (!body.hidden && !message.textContent) refresh();
  });
}
