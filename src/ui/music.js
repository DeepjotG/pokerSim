import { musicSearch, sharedSong } from './music-search.js';
import { el } from './dom.js';
import { tracks, playing } from '../net/jukebox.js';

export function mountMusic(controller, sound, toast) {
  const host = controller.you.isHost;
  const audio = new Audio();
  audio.volume = 0.3;
  const title = el('strong', {}, 'Music is off');
  const trigger = el('button.tb-btn#table-music', { type: 'button', 'aria-label': 'Table music', title: 'Table music' },
    '♫', el('span.tb-label', {}, 'Music'));
  sound.before(trigger);
  const select = el('select.mp-link', { 'aria-label': 'First song' },
    tracks.map(track => el('option', {}, track.title)));
  const button = (label, onclick) => el('button.btn.small', { type: 'button', onclick }, label);
  const send = (track, action) => {
    if (!controller.setMusic(track, action)) toast('Reconnect to change music.', 'warn');
  };
  const stop = button('Stop for all', () => send(null));
  const next = button('Next', () => send(null, 'next'));
  const volume = el('input', { type: 'range', min: 0, max: 100, value: 30, 'aria-label': 'Music volume',
    oninput: e => { audio.volume = e.target.value / 100; } });
  const mute = button('Mute', () => {
    audio.muted = !audio.muted;
    mute.textContent = audio.muted ? 'Unmute' : 'Mute';
  });
  const retry = button('Listen now', () => play());
  const upcoming = el('ol.music-queue');
  const queueBox = el('section', { hidden: true }, el('div.mp-code-row', {}, el('strong', {}, 'Up next'),
    host ? button('Clear queue', () => send(null, 'clear')) : null), upcoming);
  const shared = el('section', { hidden: true });
  let sharedId;
  const dialog = el('dialog.table-music', { 'aria-label': 'Table music', onkeydown: e => e.stopPropagation() },
    el('div.mp-code-row', {}, el('strong.mp-music-heading', {}, 'Table music'), button('Close', () => dialog.close())),
    shared,
    host ? musicSearch(send, button) : null,
    el('p', {}, 'Jukebox · Plays for everyone'),
    title,
    host ? el('div.mp-link-row', {}, next, stop) : null,
    el('div.mp-link-row', {}, mute, volume, retry),
    queueBox,
    host ? el('section', {}, el('strong', {}, 'House jukebox · Jazz & ragtime'),
      el('div.mp-link-row', {}, select, button('Play for all', () => send(select.selectedIndex)),
        button('+ Queue', () => send(select.selectedIndex, 'add')))) : null,
    el('small', {}, 'Volume is yours only. Music streams from Internet Archive. Recordings from the Library of Congress.'));
  document.body.append(dialog);
  trigger.onclick = () => dialog.showModal();

  let state, start, timer, current = -1, attempt = 0;
  let lastQueue = '';
  function play() {
    const token = ++attempt;
    retry.hidden = true;
    audio.play().catch(err => {
      if (token !== attempt) return;
      retry.hidden = false;
      retry.textContent = err.name === 'NotAllowedError' ? 'Listen now' : 'Retry';
      if (retry.textContent === 'Retry') audio.load();
      toast(err.name === 'NotAllowedError' ? 'Open ♫ Music and tap Listen now.' : 'Track unavailable. Open ♫ Music to retry.', 'warn');
    });
  }
  function sync() {
    if (!state) return;
    const live = playing(state, performance.now() - start);
    const { seconds, queue } = live;
    const key = JSON.stringify(queue);
    if (key !== lastQueue) {
      lastQueue = key;
      queueBox.hidden = !queue.length;
      upcoming.replaceChildren(...queue.map(t => el('li', {}, tracks[t].title)));
    }
    const track = tracks[live.track];
    const index = track.url;
    if (index !== current) {
      current = index;

      title.textContent = trigger.title = '♫ ' + track.title;
      audio.src = track.url;
      play();
    }
    if (audio.readyState && !audio.seeking && Math.abs(audio.currentTime - seconds) > 0.35) audio.currentTime = seconds;
  }
  audio.onloadedmetadata = sync;
  audio.onplaying = sync;
  document.addEventListener('visibilitychange', sync);
  function update(music, pick) {
    if (sharedId !== pick?.id) {
      sharedId = pick?.id;
      shared.hidden = !pick;
      shared.replaceChildren();
      if (pick) {
        shared.append(el('p', {}, 'Host’s pick · Open separately'), sharedSong(pick));
        if (host) shared.append(button('Remove link', () => send(null, 'share')));
        else toast('Host shared ' + pick.title + '. Open ♫ Music to listen.');
      }
    }
    state = music;
    stop.disabled = next.disabled = !music;
    trigger.setAttribute('aria-pressed', String(!!music));
    if (music) {
      start = performance.now() - music.elapsed;
      sync();
      timer ??= setInterval(sync, 1000);
    } else {
      queueBox.hidden = true;
      lastQueue = '';
      clearInterval(timer);
      timer = null;
      retry.hidden = true;
      title.textContent = 'Music is off';
      trigger.title = 'Table music';
      if (current !== -1) {
        current = -1;
        attempt++;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    }
  }
  return { update };
}
