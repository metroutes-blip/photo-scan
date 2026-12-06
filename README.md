# PhotoScan

Take photos of an object with your iPhone, then turn them into a 3D model on your Mac for Blender.

1. **`pwa/`**: a web app for the iPhone that guides the capture. It covers three rings around the object (low, middle, high), shows which angles are done, warns about blurry shots and exports a ZIP.
2. **`mac/`**: `photoscan`, a command-line tool that runs Apple's Object Capture on that ZIP and writes a USDZ and an OBJ.

## 1. Capture on the iPhone

The app is served at `https://<your-user>.github.io/<repo>/` (see *Hosting* below).

1. Open that address in Safari, tap **Share → Add to Home Screen**, and open it from the home screen.
2. Tap **Start camera** and allow camera and motion access. Motion access is what fills in the coverage rings.
3. Put the object on a patterned surface such as newspaper, in even light.
4. **Low ring**: hold the phone nearly level and walk around the object, taking a shot every ~15°. Each shot fills a slot on the radar at the bottom left. Then do the **Mid** ring (tilted ~30° down) and the **High** ring (~60° down).
   *Auto* mode takes the shot for you when you reach an empty slot and hold still.
5. For the underside, turn the object upside down or on its side and tap **FLIP**. That starts a fresh set of Low and Mid rings for the flipped object and keeps the earlier shots. All shots go into the same export, and Object Capture stitches both sides together.
6. **☰ → Export ZIP → Share / AirDrop** to send it to your Mac.

Shots are saved on the phone as you go, so closing the app doesn't lose them. **☰ → New scan** clears them.

Other options in **☰**:
- **Object on a turntable**: the phone stays still and you turn the object. Auto mode then takes a shot every 1–3 s. This **needs a plain, solid-colour backdrop**, because a still background confuses the reconstruction. Put any pattern (newspaper) on the turntable so it turns with the object, and use soft light from several sides. Without a backdrop, walk around the object instead.
- **Camera**: the app picks the plain wide *Back Camera*, because the Dual and Triple cameras switch lenses mid-scan, which confuses the reconstruction.
- **Review shots** lets you delete bad shots. Shots with a red border looked blurry, and they're left out of the export by default.

## 2. Build the model on the Mac

Needs macOS 14 or later on Apple silicon, plus Xcode or the Command Line Tools (`xcode-select --install`).

```bash
cd mac
swift build -c release
.build/release/photoscan ~/Downloads/scan-20261205-1510.zip
```

That writes `scan-20261205-1510.usdz` and `scan-20261205-1510_obj/` next to the ZIP. Useful options:

| Option | What it does |
| --- | --- |
| `-d full` | More detail (`preview`, `reduced`, `medium` (default), `full`, `raw`) |
| `-f usdz` / `-f obj` | Write only one format |
| `-o ~/Desktop/cn80` | Choose where the output goes |
| `--open` | Open the USDZ in Preview when done |
| `--unordered` | If the photos weren't taken in order around the object |
| `--no-mask` | Keep the background, if the object gets cut off |

If the export came in several parts, pass them all: `photoscan scan-part1.zip scan-part2.zip`. A plain folder of photos works too.

Different scans are never mixed together. `photoscan ~/Downloads/scan-*.zip` builds a separate model for each scan it finds, and combines only the `-part1`, `-part2`… pieces of the same export. Existing models are never overwritten: running again (say with `-d full`) writes `scan-…-full.usdz`, and a repeat run adds `-2`, `-3`… to the name.

To run it from anywhere: `cp .build/release/photoscan /usr/local/bin/`.

## 3. Into Blender

Use **File → Import → Universal Scene Description** for the `.usdz`, or **Wavefront (.obj)** for the files in the `_obj` folder. Photos alone don't give a true scale, so scale the model to a known measurement (for example, the Dolphin CN80 is 20.4 cm long).

## Hosting

Camera access needs HTTPS, so the PWA is deployed to GitHub Pages by `.github/workflows/pages.yml` on every push to `main` that touches `pwa/`. To turn it on once, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**. For a quick local test on a computer, `cd pwa && python3 -m http.server` and open `http://localhost:8000`, since localhost counts as secure.

## Limits

- Safari only gives web apps the video stream, so photos are 4K video frames rather than full 12/48 MP stills, and they carry no lens or gravity data. Object Capture copes, but a native app would do slightly better.
- Black plastic, glossy screens, glass and very plain surfaces scan badly with any photogrammetry. Removable scanning spray or dry shampoo makes a big difference.
