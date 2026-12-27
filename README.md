<p align="center">
  <img src="build/icon.png" alt="Windcros browser icon" width="144">
</p>

<h1 align="center">Windcros</h1>

<p align="center">
  <strong>A fast, customizable desktop browser built for exploring the web your way.</strong>
</p>

<p align="center">
  <a href="https://github.com/Samiyyan/windcros/releases/latest"><img src="https://img.shields.io/github/v/release/Samiyyan/windcros?display_name=tag&style=flat&color=4f46e5" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat" alt="MIT License"></a>
  <a href="https://github.com/Samiyyan/windcros/stargazers"><img src="https://img.shields.io/github/stars/Samiyyan/windcros?style=flat&color=f59e0b" alt="GitHub stars"></a>
  <a href="https://discord.gg/2d7E8vAJMv"><img src="https://img.shields.io/badge/Discord-Join%20the%20community-5865F2?logo=discord&logoColor=white&style=flat" alt="Join the Windcros Discord"></a>
</p>

<p align="center">
  <a href="https://samiyyan.github.io/windcros/"><strong>Website</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Samiyyan/windcros/releases">Releases</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Samiyyan/windcros/issues">Issues</a>
  &nbsp;·&nbsp;
  <a href="CONTRIBUTING.md">Contributing</a>
  &nbsp;·&nbsp;
  <a href="https://discord.gg/2d7E8vAJMv">Discord</a>
</p>

---

Windcros is an open-source browser for **Windows, macOS, and Linux**, powered by Electron and Chromium. It brings real web tabs, split-screen browsing, deep customization, and live Discord Rich Presence together in one desktop app.

## Features
WindCros is a feature rich browser featuring the essentials everyone needs with a few nice QOL features such as:
- **Split-screen browsing**: Work with two pages side by side. No more need to constantly switch tabs !
- **Stay productive**: We offer a notepad so you can stay productive and take notes without leaving the browser !
- **Always up to date**: We check for security flaws every Saturday so you can stay secured and stop worrying about your data.
- **Discord Rich Presence**: Want to flex ? Show what you're doing on Discord with the Rich Presence feature !
- **Customizable**: The default theme looks boring ? Change it !

## Download
WindCros is **free and open-source under the MIT license**.

Get the latest build today from **[GitHub Releases](https://github.com/Samiyyan/windcros/releases/latest)**.

| Platform | Available builds |
| --- | --- |
| Windows | `.exe` installer and portable `.zip` |
| macOS | `.dmg` and `.zip` for Intel and Apple Silicon |
| Linux | `.AppImage`, `.deb`, and `.tar.gz` |

> **macOS note:** Builds are unsigned. On first launch, right-click the app and choose **Open**.

## Run locally

If you hate yourself and want to run the whole thing locally then...

Install [Node.js 20 or newer](https://nodejs.org/), then run these commands from the project folder:

```bash
npm install
npm start
```

`npm start` opens the Windcros desktop window. For Discord Rich Presence, keep the Discord desktop app open and enable Rich Presence in Windcros. Opening `src/index.html` directly in a regular browser does not provide desktop features such as real tabs or Discord RPC.

Useful commands:

```bash
npm run lint       # run project sanity checks
npm run dist:dir   # build an unpacked app for testing
npm run dist:win   # build Windows installer and zip
```

## Community

Questions, ideas, or just want to hang out? **[Join the Windcros Discord](https://discord.gg/2d7E8vAJMv).**

## Contributing

Bug reports and contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started. The project’s CI runs sanity checks and builds installers for Windows, macOS, and Linux.

## License

Windcros is released under the [MIT License](LICENSE).
