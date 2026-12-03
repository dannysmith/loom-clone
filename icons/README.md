# The app icon

A glossy coral record dot in a silver ring on a charcoal tile: the menu bar's `record.circle`, made solid.

- `AppIcon.icon/`: the icon, as an Icon Composer document. It's the source of truth. `app/project.yml` adds it to the Mac app, and Xcode compiles it at build time into `Assets.car`, which macOS draws as Liquid Glass in the Default, Dark, Clear and Tinted appearances, plus an `AppIcon.icns` fallback. `icon.json` sets the tile's gradient and the glass settings; `Assets/ring.svg` and `Assets/dot.svg` are the two layers.
- `icon-display.png`: the icon rendered in 3D, 2048px, the tile alone on transparency. For the website and anywhere it's shown large. `render-display-icon.py` makes it in Blender, and from it the 96px `server/public/images/app-icon.png` the admin sidebar shows.

The public viewer pages don't use this icon; they use the avatar.

## Changing the icon

1. Edit `AppIcon.icon` in Icon Composer (`open icons/AppIcon.icon`) or by hand. Keep the ring and dot as `<circle id="ring">` and `<circle id="dot">`, because the Blender script reads their centres, radii and the ring's `stroke-width`.
2. Rebuild the app (`cd app && make run`) to see the new icon.
3. If the shapes changed, re-render the 3D versions. Their materials, colours and lights are set in the script:

   ```sh
   /Applications/Blender.app/Contents/MacOS/Blender --background --factory-startup \
       --python icons/render-display-icon.py
   ```

Blender and Icon Composer use the GPU, so run them from a normal terminal, not a sandbox.

To preview one Liquid Glass appearance without building the app, use Icon Composer's `ictool`, with `--rendition` set to `Default`, `Dark`, `ClearLight`, `ClearDark`, `TintedLight` or `TintedDark`. It writes Display P3.

```sh
"$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool" icons/AppIcon.icon \
    --export-image --output-file glass.png --platform macOS --rendition Dark --width 512 --height 512 --scale 1
```
