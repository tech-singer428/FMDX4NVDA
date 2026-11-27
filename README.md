# FMDX4NVDA

A screen-reader friendly client for [fm-dx-webserver](https://github.com/NoobishSVK/fm-dx-webserver) FM tuners, for Windows.

Everything is typed commands and plain lines of text. Nothing on screen is redrawn, so NVDA, JAWS and Narrator read each new line once, in order. The server list and the action menu open as standard Windows windows, a list and a tree, that screen readers handle natively.

## Features

- Tune, step up and down, listen to the tuner's audio, and set the volume.
- Hear the frequency, station name, RadioText and song title spoken automatically as they change. Each kind of announcement can be switched on or off.
- Ask for status, signal strength, station name and PI code, RadioText, transmitter details, all RDS data, or server details at any time.
- Change the antenna, bandwidth, AGC, iMS, EQ and forced stereo, or send raw tuner commands.
- Pick a server from the public fmdx.org list in a searchable window. It reconnects to the last server you used on the next start.
- An action menu window, opened with Tab or F2, for when you don't remember a command.

The full list of commands is in [COMMANDS.txt](COMMANDS.txt). Type `h` in the program to hear it.

## Requirements

- Windows 10 or 11. The windows use PowerShell and Windows Forms, which come with Windows.
- [Node.js](https://nodejs.org/) 20 or newer.
- `ffplay` and `ffmpeg` on the PATH, for audio. The easiest way to get them is:

  ```
  winget install Gyan.FFmpeg
  ```

## Install

```
git clone https://github.com/tech-singer428/FMDX4NVDA.git
cd FMDX4NVDA
npm install
```

## Run

From the project folder:

```
fmdx-a
```

or `npm start`. To run it from anywhere, put the project folder on your PATH, or run `npm install -g .` once.

Options:

```
fmdx-a --url <address>   connect straight to a server
fmdx-a --auto-play       start audio as soon as it connects
fmdx-a --no-resume       open the server list instead of reconnecting to the last server
fmdx-a --quiet           start with automatic announcements off
fmdx-a --debug           print connection diagnostics
fmdx-a --help            print the help and exit
```

Settings, the last server and the signal unit, are saved in `.fm-dx-console.json` in your user folder.

## Credits and licence

FMDX4NVDA is built on [fm-dx-console](https://github.com/bkram/fm-dx-console) by bkram. Its connection, audio, RDS decoding and tuner information code is used here, mostly unchanged. The user interface is new.

Like fm-dx-console, this program is free software under the GNU General Public License, version 3 only. See [LICENSE](LICENSE).

This program comes with ABSOLUTELY NO WARRANTY. See sections 15 and 16 of the [LICENSE](LICENSE) for details.
