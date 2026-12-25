import { el } from './dom.js';

export function musicSearch(send, button) {
  const input = el('input.mp-link', { type: 'search', placeholder: 'Song or artist, e.g. Drake', 'aria-label': 'Song or artist', maxlength: 80, required: true });
  const submit = el('button.btn.primary.small', { type: 'submit' }, 'Search');
  const status = el('small', { role: 'status' }, 'Share a song link with the table. Each player opens it separately.');
  const list = el('div.music-results');
  const form = el('form.mp-link-row', {}, input, submit);
  form.onsubmit = async event => {
    event.preventDefault();
    const term = input.value.trim();
    if (!term) return;
    submit.disabled = true;
    list.replaceChildren();
    status.textContent = 'Searching Apple Music…';
    try {
      const query = new URLSearchParams({ term, country: 'ca', media: 'music', entity: 'song', limit: 25 });
      const response = await fetch('https://itunes.apple.com/search?' + query, {
        signal: AbortSignal.timeout(15000), referrerPolicy: 'no-referrer',
      });
      if (!response.ok) throw new Error('Catalog unavailable');
      const { results } = await response.json();
      for (const { trackId, trackName, artistName } of results) {
        if (!trackId || !trackName || !artistName) continue;
        const pick = { id: trackId, title: trackName.slice(0, 120), artist: artistName.slice(0, 100) };
        list.append(el('div.music-result', {}, el('div', {}, el('strong', {}, pick.title), el('small', {}, pick.artist)),
          el('div.music-actions', {}, button('Share', () => send(pick, 'share')))));
      }
      status.textContent = list.childElementCount ? 'Share a link for individual listening.' : 'No matches. Try another title or artist.';
      list.scrollTop = 0;
    } catch {
      status.textContent = 'Apple Music search unavailable. Try again shortly.';
    } finally {
      submit.disabled = false;
    }
  };
  return el('section', {}, form, status, list);
}

export function sharedSong(pick) {
  const query = encodeURIComponent(pick.title + ' ' + pick.artist);
  const link = (label, href) => el('a.btn.small', { href, target: '_blank', rel: 'noopener noreferrer' }, label);
  return el('div', {}, el('strong', {}, pick.title + ' · ' + pick.artist),
    el('div.mp-link-row', {}, link('Apple Music', 'https://music.apple.com/ca/song/' + pick.id),
      link('Search Spotify', 'https://open.spotify.com/search/' + query)));
}
