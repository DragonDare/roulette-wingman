# Gender Filter for Chrome

Skips men on Chatroulette automatically. Everything is judged on your own computer: no video or sound is sent anywhere.

## Install (once)

**Mac:** open *Terminal* (⌘ Space, type `Terminal`) and paste:

```bash
curl -fsSL https://raw.githubusercontent.com/DragonDare/roulette-wingman/main/install-mac.sh | bash
```

**Windows:** open *PowerShell* (Start, type `PowerShell`) and paste:

```powershell
irm https://raw.githubusercontent.com/DragonDare/roulette-wingman/main/install-windows.ps1 | iex
```

It downloads about 120 MB into a folder called `GenderFilter` in your user folder. Then, in Chrome:

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and choose the `extension` folder inside `GenderFilter`
4. Open or reload chatroulette.com. The panel appears at the bottom left.

Keep the `GenderFilter` folder where it is, and leave *Developer mode* on: Chrome loads the extension from there. A Mac may say that a background item was added: that is the updater.

## The first chat

1. Allow the camera and microphone for the site and start chatting as usual. Click once anywhere on the page, or it can't hear the strangers.
2. Click the extension's icon in Chrome's toolbar (behind the puzzle piece). Under **Next button** it should say *Auto-detected*. If not: **Teach Next button**, then click the site's Next button once.
3. That's it. Men are skipped, and so are group chats, two or more people in one video (also somebody further back in the room), and anyone who shows no face and says nothing for 5 seconds (you can choose 1 to 10 seconds in the popup). A woman on her own stays, and once you are with her, somebody who walks through behind her does not end it.

## Using it

- **You can look away.** When a woman is on screen, it chimes and the page pulses green, until you say something or move the mouse. It also works while you are in another tab or window: the tab's title says *♀ Woman on screen*. Amber means it needs you, for example because the site is asking something.
- **Keep** on the panel: this person is never skipped. **Pause**: leaves this person alone, and goes on by itself with the next one.
- **The panel**: green strip = they stay, red = being skipped. Below it: the face, the voice, who ended the last chat, and your spoken words. Point at anything for more. Drag it where it isn't in the way; **–** makes it a small bar.
- **Skip word and pause word** (optional): press **skip: teach** or **pause: teach** on the panel and say a word of your own three times, one you never say in a chat (*next please*, *bubblegum*). If you take something people say all the time, like *wait, what?*, you have to say it twice in a row when a woman is on screen, or once you're talking with someone. From then on, saying it skips or pauses, without your hands. You don't have to sit close. If it misses you, say it again right away. With headphones, or the stranger not too loud, it hears you best.
- After every chat a label says who ended it: *Filter skipped them*, *You skipped them* or *They skipped you*. Being skipped by a woman hurts less in your own words: type them in the popup (*When she skips you, show*). A voice can say "She wasn't worth it" too, if you switch that on.
- Everything can be switched on or off in the popup (the extension's icon).
- **Something wrong?** Popup → **Copy diagnostics**, soon after it happened, and send the text to whoever gave you this. It is plain text: readings, settings, what the page's buttons, messages (like *Searching…*) and videos look like to the extension, and which buttons you pressed after it had called you because nobody came. No pictures, no sound, nothing you type.

## Updates

They arrive by themselves: your computer looks for a new version every 10 minutes and downloads only what changed. The number at the bottom of the extension's popup tells you which build you have.

Turn updates off:

- Mac: `bash ~/GenderFilter/update.sh --uninstall`
- Windows: `powershell -ExecutionPolicy Bypass -File "$HOME\GenderFilter\update.ps1" -Uninstall`

## Good to know

- It makes mistakes, in both directions: it goes by looks and voice only. (Posters and photos on their wall don't count: it can tell them from people.) Press **Keep** on the panel for someone it should never skip.
- **Children:** Chatroulette is for adults. Somebody who looks like a child is skipped, and *Looks young: check their age* means it isn't sure. It misses many teenagers: if somebody could be under 18, skip them yourself.
- Your microphone is used to hear your two words and whether you are talking, on your computer only. No sound is kept, just a few numbers describing your words.
- Chatroulette's rules may forbid tools like this; using it is your own decision.
- Licences of the models and libraries inside: `extension/models/THIRD_PARTY_NOTICES.txt`.
