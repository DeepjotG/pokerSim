// Library of Congress National Jukebox, pre-1923 recordings streamed by Internet Archive.
// Durations from archive.org/metadata, in seconds.
export const tracks = [
  [29018, 'Rose Room', 163.42],
  [656682, 'Indiana', 211.41],
  [62018, 'Syncopate', 175.26],
  [190689, 'The Music Box Rag', 212.87],
  [39384, 'Home Again Blues', 176.33],
  [188961, 'Baltimore Buzz', 185.84],
  [39413, 'Love Bird', 202.66],
  [40557, 'San', 179.02],
  [667442, 'Cutie', 179.57],
].map(([id, title, duration]) => {
  const slug = title.toLowerCase().replaceAll(' ', '-');
  const key = 'jukebox-' + id;
  return { title, duration, url: 'https://archive.org/download/loc-' + key + '-' + slug + '/' + key + '_' + slug + '.mp3' };
});

const cycle = tracks.reduce((sum, track) => sum + track.duration, 0);

// The room clock drives transitions, even when a listener is buffering or muted.
export function position(index, elapsedMs) {
  let seconds = Math.max(0, elapsedMs) / 1000 % cycle;
  while (seconds >= tracks[index].duration) {
    seconds -= tracks[index].duration;
    index = (index + 1) % tracks.length;
  }
  return { index, seconds };
}

// Consume queued selections before returning to the rotating house playlist.
export function playing({ track, queue = [] }, elapsed) {
  let seconds = Math.max(0, elapsed / 1000);
  for (let i = 0; i <= queue.length; i++) {
    const duration = tracks[track].duration;
    if (seconds < duration) return { track, seconds, queue: queue.slice(i) };
    seconds -= duration;
    if (i < queue.length) track = queue[i];
  }
  const next = (track + 1) % tracks.length;
  const pos = position(next, seconds * 1000);
  return { track: pos.index, seconds: pos.seconds, queue: [] };
}
