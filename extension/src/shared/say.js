/*
 * "She wasn't worth it": said aloud when a woman has skipped you (off by default, see the popup).
 *
 *  - The computer's own voice says it: nothing is downloaded and nothing is sent anywhere (voices that need
 *    the internet are never used).
 *  - Only while nobody is there: that voice does not come from Chrome, so Chrome may not take it out of your
 *    microphone, and the next stranger would hear it. stop() when somebody comes (main.js).
 *
 *   const line = CRGA.createLine();   line.say();   line.stop();
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});

  CRGA.LINE = "She wasn't worth it.";
  // Pleasant voices of macOS and Windows, best first. (A Mac also has joke voices for English: bells, whispers...)
  const GOOD = ['Rishi', 'Daniel', 'Samantha', 'Alex', 'Karen', 'Ravi', 'David', 'Mark', 'Zira', 'Heera'];

  /** @param voices speechSynthesis.getVoices()  @returns the one to use, or null: none on this computer */
  CRGA.pickVoice = function pickVoice(voices) {
    const here = voices.filter((v) => v.localService && /^en([-_]|$)/i.test(v.lang));
    for (const name of GOOD) {
      const v = here.find((x) => new RegExp(`\\b${name}\\b`).test(x.name));
      if (v) return v;
    }
    return here.find((v) => v.default) || here[0] || null;
  };

  CRGA.createLine = function createLine(synth = root.speechSynthesis) {
    let current = null; // (kept: Chrome forgets an utterance nobody holds, and its events)
    if (synth) synth.getVoices(); // (the first call only starts loading the list)
    return {
      /** @returns the voice's name, or null: nothing is said */
      say({ volume = 1, onEnd } = {}) {
        const voice = synth && CRGA.pickVoice(synth.getVoices());
        if (!voice) return null;
        const u = new root.SpeechSynthesisUtterance(CRGA.LINE);
        Object.assign(u, { voice, lang: voice.lang, volume, rate: 0.95 });
        u.onend = u.onerror = (e) => {
          if (current !== u) return;
          current = null;
          if (onEnd) onEnd(e.type === 'end' ? 'said' : e.error);
        };
        current = u;
        synth.speak(u);
        return voice.name;
      },
      stop() {
        if (!current) return;
        current = null;
        synth.cancel();
      },
    };
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
