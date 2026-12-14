# Carpet simulator

Preview a carpet in the living-room photo before buying it. Everything runs in the browser: no backend, and carpet photos never leave the device.

## Use

1. Double-click `index.html` (Chrome, Edge, Firefox or Safari; WebGL2 is required), or open the hosted copy on a phone (see below).
2. Add a carpet:
   - **Take a photo** (phones and tablets) opens the rear camera.
   - **Choose photo…** picks one from the photo library or the files.
   - **From a web address…** takes the address of a carpet picture on a shop's website. On a computer, right-click the picture → *Copy image address*. On a phone, long-press it → *Copy*, then tap **Paste** in the dialog (a copied picture works as well as a copied address). Use the picture's address, not the page's.
   - On a computer you can also drop an image on the page (a picture dragged from another tab works too), or paste an image or a picture's address with Ctrl+V.
3. The large editor opens. Drag the 4 handles onto the carpet's corners, then enter its **length** (amber edges) and **width** (teal edges) in cm.
   - To zoom, use the scroll wheel or pinch. Double-click or double-tap zooms in and back out.
   - While you drag a handle, a magnifier shows the corner beside your finger, not under it.
   - **Enlarge** reopens the large editor later. The small one in the sidebar works too.
4. The carpet is laid against the cyan line, centered.
   - **Moving it:** drag it in the photo to move it along the line and away from it. It snaps back onto the line and to the center when it comes close.
   - **Exact values:** the two sliders set the position, and **Back against the line** resets it. All distances are measured from the cyan line.
   - **Arrow keys:** they move it 1 cm in the arrow's direction on screen; with Shift, 10 cm.
   - **Rotate 90°** (R) changes which side runs along the line.
   - **Bigger than the area:** sides up to 600 cm are accepted. A carpet longer than the line overhangs both its ends (centered by default; it can slide until one end is flush). A carpet deeper than the area stays against the line. The part outside the painted floor is not drawn: see [Seeing more of a large carpet](#seeing-more-of-a-large-carpet).
5. Finish up:
   - Hold **Compare** (or Space) to see the empty room.
   - **Lines** (G) hides the guides and measurements.
   - ⤢ (X) shows the room full screen.
   - **Download image** exports the full-resolution JPEG. On phones, **Share image…** sends it straight to a messaging app.

Carpets, with their corners, size and position, are kept in the browser's storage (IndexedDB), per browser and per device.
The view settings (room lighting, brightness, edge shadow, lines) are shared by all carpets.

**Pictures from a web address:** a browser only lets a page read another website's picture when that website allows it. Many shop image servers do. For the others, the picture is fetched through **wsrv.nl**, a free, open-source image proxy, which then sees the picture's address. To turn that off, set `imageProxy` to `""` in `CONFIG` at the top of `js/app.js`. Those pictures then have to be saved on the device and added with **Choose photo…**.

**"Room lighting on the carpet"** darkens the carpet where the floor is in shadow (near the sofas, under the side table).
It ignores the window reflections on the glossy tiles: a matte carpet doesn't reflect them, and copying them made the carpet look see-through.
At 0% the carpet looks exactly as photographed.

**"Edge shadow on the floor"** adds a thin shadow on the floor right along the carpet's edges, like the one a real carpet's thickness casts. It helps the carpet sit on the floor rather than float above it. 0% turns it off.

Carpet photos are always drawn fully opaque. Some shop images (often PNG or WebP) are saved partly transparent; the transparency is removed when the photo is added or opened, so the floor never shows through.

## Using it on a phone

A phone can't open a page from its own storage, so the folder has to be on a website (https).
Any static host works, because the files are plain and nothing runs on the server:

- **Netlify Drop:** drag the folder onto app.netlify.com/drop.
- **Cloudflare Pages.**
- **GitHub Pages.**

Anyone who has the address can see the living-room photo. Hosts with password protection exist if that matters.

Once it is hosted:

- **Add to Home Screen** (Safari's Share menu, or Chrome's menu). It then opens full screen, works offline (useful in a shop with poor reception), and on iPhone the saved carpets are not deleted after 7 days without visits.
- The carpets you save on the phone stay on the phone. They are not synced with a computer.

After changing any file on the host, change `CACHE` in `sw.js` (e.g. `-v2`) so installed copies pick up the update on their next launch.

## Files

| File | Role |
|---|---|
| `living_room.png` | the room photo |
| `entire_area.png` | magenta: the reference area, a 240 × 240 cm square on the floor; it sets the perspective |
| `visible_area.png` | green: floor visible in the photo; the carpet is drawn only there |
| `hidden_area.png` | red: floor hidden by furniture (used by the "x-ray" view) |
| `constraint.png` | cyan: the edge every carpet starts from |
| `assets.js` | **generated**: the 5 images above, embedded so the page works from `file://` |
| `build-assets.mjs` | regenerates `assets.js` |
| `index.html`, `js/*.js` | the app (plain scripts, no dependencies) |
| `manifest.webmanifest`, `sw.js`, `icons/` | install-as-app and offline support (only used when hosted) |

## Changing the photo or the masks

Replace the PNGs (keep the colours, and draw the area as a 4-sided shape), then run:

```
node build-assets.mjs
```

The area corners and the constraint edge are detected from the masks when the page loads.
The area size (240 × 240 cm) and the names of the two ends of the line are in `CONFIG` at the top of `js/app.js`.

### Seeing more of a large carpet

The carpet is drawn only on floor painted green (visible) or red (hidden) in the masks, and today both masks stop at the magenta square. For a carpet bigger than 240 × 240 cm, the editor says how much of it falls outside and is not drawn; the outline still shows its full extent, dashed.

To see it all, paint more floor in `visible_area.png` (green where the floor is visible) and `hidden_area.png` (red where furniture covers it), past the magenta square, then run `node build-assets.mjs` and reload.

- Leave `entire_area.png` exactly as it is: its 4 corners must remain a true 240 × 240 cm square, because the perspective comes from them.
- Paint only real floor, in the same plane. The far wall or the sofa backs would get carpet drawn on them.

## How it works

- **Floor geometry:** the magenta shape is a perspective view of a 240 × 240 cm square. Its 4 corners give a homography from floor centimetres to photo pixels.
- **Carpet photo:** the 4 corners you pick on it give a second homography, which straightens the carpet.
- **Rendering:** a WebGL2 shader maps every screen pixel through both homographies. It uses mipmaps and anisotropic filtering, blends in linear sRGB, and anti-aliases the carpet edges.
- **Visibility and lighting:** the carpet is shown only where `visible_area.png` is green. It is shaded by a lighting map estimated from the floor's brightness:
  - Shadows come from a masked blur of the visible floor, normalised by its median.
  - Bright spots only count through a much wider blur, and at a third of their strength.
- **Test pages:**
  - `index.html?selftest` runs the geometry checks and shows the results in the sidebar.
  - `index.html?demo=grid&L=200&W=160` shows a test grid without touching the library. Extra parameters: `rot=1`, `offset=10`, `gap=20`, `xray=1`, `lines=0`, `view=area`.
