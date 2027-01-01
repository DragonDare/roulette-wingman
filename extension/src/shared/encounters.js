/*
 * EncounterTracker: counts every stranger exactly once as
 *   males   - a male was detected (face or voice), whether or not the skip click worked
 *   females - confirmed female (face or voice)
 *   unclear - left before we could tell (no face and no voice, or the model stayed unsure), or looked under age
 *   groups  - a group chat (2+ strangers on screen), or somebody who isn't alone in their own video
 *
 * A stranger first counted female who is later skipped because a man appeared is moved
 * from "females" to "males" (the connection contained a male).
 *
 * Every method returns the counter changes to apply: [{kind, delta}].
 * Pure logic, no DOM: unit-tested from Node.
 */
(function (root) {
  const CRGA = (root.CRGA = root.CRGA || {});
  const KIND = { male: 'males', female: 'females', group: 'groups' };
  const FINAL = new Set(['male', 'group']); // once decided, never changes

  class EncounterTracker {
    constructor() {
      this.key = null;
      this.verdict = null; // null | 'male' | 'female'
      this.seen = false; // at least one video frame of this stranger was analysed
    }

    /** A stranger (identified by their video track id) is on screen. */
    start(key) {
      if (key === this.key) return [];
      const changes = this.end();
      this.key = key;
      return changes;
    }

    /** Somebody joined or left the same chat (group chats): still the same encounter. */
    rename(key) {
      if (this.key != null) this.key = key;
    }

    /** We actually looked at this stranger's video. */
    markSeen() {
      if (this.key != null) this.seen = true;
    }

    /** @param verdict 'male' | 'female' | 'group' */
    classify(verdict) {
      if (this.key == null || this.verdict === verdict || FINAL.has(this.verdict)) return [];
      const changes = [];
      if (this.verdict === 'female') changes.push({ kind: 'females', delta: -1 });
      this.verdict = verdict;
      this.seen = true;
      changes.push({ kind: KIND[verdict], delta: 1 });
      return changes;
    }

    /** The stranger left (skipped, replaced, or their video disappeared). */
    end() {
      const changes = [];
      if (this.key != null && !this.verdict && this.seen) changes.push({ kind: 'unclear', delta: 1 });
      this.key = null;
      this.verdict = null;
      this.seen = false;
      return changes;
    }
  }

  /**
   * Who ended the chat that just ended? The site doesn't say, so:
   *   'filter' - the filter had just pressed Next
   *   'you'    - you had: on the panel, with your skip word, or on the site itself
   *              (a button click or a key press shortly before the stranger's video went away)
   *   'them'   - neither: they skipped you (or lost their connection, which looks the same)
   * @param skippedBy 'filter' | 'you' | null: the press this copy of the extension made
   * @param lastInput when you last used the site's buttons / keys yourself { next, other } (ms)
   */
  const YOUR_PRESS = { next: 4000, other: 1500 };
  function whoEnded(skippedBy, lastInput, now) {
    if (skippedBy) return skippedBy;
    const l = lastInput || {};
    if (now - (l.next ?? -Infinity) <= YOUR_PRESS.next || now - (l.other ?? -Infinity) <= YOUR_PRESS.other) return 'you';
    return 'them';
  }

  /**
   * Which of the older chats "Copy diagnostics" still lists, i.e. which ones you may ask about later: you ended it, a
   * voice was heard, the site needed you, *looks under age*, *not alone*, a long talk. And a man's looks as the reason although that
   * may have been a mistake: there was a second face (her pictures, a friend), or the face looked like a woman's for a moment.
   * @param c as noteChat in main.js writes them: faces ["99 (94/98) 71px s87 + 20 (47/25) 75px s86", ...], one text per look
   */
  function worthALook(c) {
    if (c.who === 'you' || c.voice || c.voiceHeld || c.needsYou || /under age|not alone/.test(c.why || '') || c.s >= 15) return true;
    if (c.who !== 'filter') return false;
    return !!(c.crowd || c.pictures) || (c.faces || []).some((look) => look.split(' + ').length > 1 || parseInt(look, 10) < 50);
  }

  CRGA.whoEnded = whoEnded;
  CRGA.worthALook = worthALook;
  CRGA.EncounterTracker = EncounterTracker;
  if (typeof module !== 'undefined' && module.exports) module.exports = CRGA;
})(typeof globalThis !== 'undefined' ? globalThis : this);
