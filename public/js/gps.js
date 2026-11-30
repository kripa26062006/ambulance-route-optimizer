// Real GPS from the browser (phone, tablet or laptop).
// Works on http://localhost and on https:// pages only (browser security rule).
const GPS = (() => {
  let watchId = null;

  const supported = () => 'geolocation' in navigator;
  const toFix = (p) => ({
    lat: p.coords.latitude,
    lng: p.coords.longitude,
    accuracy: p.coords.accuracy,
    speed: p.coords.speed, // metres/second or null
    heading: p.coords.heading,
  });

  // Starts watching the position. onFix is called for every new position.
  function start(onFix, onError) {
    if (watchId != null) return;
    if (!supported()) {
      onError({ code: 0, message: 'This browser has no GPS support.' });
      return;
    }
    watchId = navigator.geolocation.watchPosition((p) => onFix(toFix(p)), onError, {
      enableHighAccuracy: true,
      maximumAge: 1000,
      timeout: 20000,
    });
  }

  function stop() {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }

  // One position, as a promise
  function getOnce() {
    return new Promise((resolve, reject) => {
      if (!supported()) return reject({ code: 0, message: 'This browser has no GPS support.' });
      navigator.geolocation.getCurrentPosition((p) => resolve(toFix(p)), reject, {
        enableHighAccuracy: true,
        timeout: 15000,
      });
    });
  }

  // A friendly message for a geolocation error
  function explain(err) {
    if (err && err.code === 1) return 'Location permission was denied. Allow location for this site in the browser.';
    if (err && err.code === 2) return 'Your location could not be found. Check that GPS / location is turned on.';
    if (err && err.code === 3) return 'Getting your location took too long. Try again.';
    return (err && err.message) || 'Could not get your location.';
  }

  return { start, stop, getOnce, explain, get active() { return watchId != null; } };
})();