"""Renders the app icon in 3D with Cycles on the GPU: a glossy coral record dot in a silver
ring on a charcoal tile.

- icons/icon-display.png: the tile alone on transparency, 2048px. For the website.
- server/public/images/app-icon.png: the same, 96px, for the admin sidebar.

    /Applications/Blender.app/Contents/MacOS/Blender --background --factory-startup \
        --python icons/render-display-icon.py

The ring and dot are read from AppIcon.icon/Assets (their <circle> elements), so moving or
resizing them there carries over. The tile is Apple's shape. The 3D shapes, materials,
colours and lights are this script's own.

1 Blender unit = 100 tile units (1024 square, y down), seen from straight above by an
orthographic camera.
"""

import math
import re
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Vector

HERE = Path(__file__).resolve().parent
DISPLAY = HERE / "icon-display.png"
ADMIN = HERE.parent / "server/public/images/app-icon.png"
SIZE = 2048
ADMIN_SIZE = 96

# Apple's macOS icon tile outline, in tile units.
TILE = (
    "M349.1,0 L674.9,0 C847.3,0 900,35.1 944.4,79.6 C988.9,124 1024,176.7 1024,349.1 L1024,674.9 "
    "C1024,847.3 988.9,900 944.4,944.4 C900,988.9 847.3,1024 674.9,1024 L349.1,1024 C176.7,1024 124,988.9 79.6,944.4 "
    "C35.1,900 0,847.3 0,674.9 L0,349.1 C0,176.7 35.1,124 79.6,79.6 C124,35.1 176.7,0 349.1,0 Z"
)


# --- Reading the icon --------------------------------------------------------------


def circle(name):
    """The <circle id=name> in AppIcon.icon/Assets/<name>.svg: centre, radius, stroke width."""
    svg = ET.parse(HERE / "AppIcon.icon/Assets" / f"{name}.svg")
    c = next(e for e in svg.iter() if e.get("id") == name)
    return (float(c.get("cx")), float(c.get("cy"))), float(c.get("r")), float(c.get("stroke-width", 0))


def tile_outline(spacing=2.0):
    """Points round the tile, roughly `spacing` units apart. Absolute M, L, C and Z only."""
    points, current = [], None
    for command, args in re.findall(r"([MLCZ])([^MLCZ]*)", TILE):
        values = [float(n) for n in re.findall(r"-?\d*\.?\d+", args)]
        pts = list(zip(values[::2], values[1::2]))
        if command in "ML":
            current = pts[0]
            points.append(current)
        elif command == "C":
            c1, c2, end = pts
            steps = max(8, int(np.linalg.norm(np.diff([current, c1, c2, end], axis=0), axis=1).sum() / spacing))
            for t in np.linspace(0, 1, steps + 1)[1:]:
                u = 1 - t
                points.append(tuple(u**3 * current[k] + 3 * u * u * t * c1[k] + 3 * u * t * t * c2[k] + t**3 * end[k] for k in range(2)))
            current = end
    points = np.array(points)
    return points[np.linalg.norm(np.diff(points, axis=0, append=points[:1]), axis=1) > 0.2]


# --- Meshes ------------------------------------------------------------------------


def world(x, y, z=0.0):
    return ((x - 512) / 100, (512 - y) / 100, z / 100)


def finish_mesh(name, vertices, faces, material):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.validate()
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    mesh.shade_smooth()
    mesh.set_sharp_from_angle(angle=math.radians(50))
    mesh.materials.append(material)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    return obj


def tile(material, z0=-80, wall=56, radius=30, rise=24):
    """The tile: a slab whose top rounds over from the edge, with its top at z = 0."""
    outline = tile_outline()
    closed = np.vstack([outline, outline[:1]])
    along = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(closed, axis=0), axis=1))])
    at = np.linspace(0, along[-1], int(along[-1] / 2.0), endpoint=False)
    outline = np.stack([np.interp(at, along, closed[:, k]) for k in range(2)], 1)  # evenly spaced
    tangent = np.roll(outline, -3, axis=0) - np.roll(outline, 3, axis=0)
    tangent /= np.linalg.norm(tangent, axis=1, keepdims=True)
    normal = np.stack([-tangent[:, 1], tangent[:, 0]], 1)
    if ((outline.mean(0) - outline) * normal).sum() < 0:
        normal = -normal

    steps = np.radians(np.arange(0, 91, 5))
    rings = [outline + normal * radius * (1 - math.cos(a)) for a in steps]
    heights = [wall + rise * math.sin(a) for a in steps]
    n = len(outline)
    vertices = [world(x, y, z0) for x, y in outline]
    for ring, height in zip(rings, heights):
        vertices += [world(x, y, z0 + height) for x, y in ring]
    faces = [tuple(range(n))]
    for k in range(len(rings)):
        a, b = k * n, (k + 1) * n
        faces += [(a + i, b + i, b + (i + 1) % n, a + (i + 1) % n) for i in range(n)]
    last = len(rings) * n
    faces.append(tuple(range(last + n - 1, last - 1, -1)))
    return finish_mesh("tile", vertices, faces, material)


def lathe(name, centre, profile, material, closed=False, segments=256):
    """Revolve a (radius, height) profile round `centre`. Points at radius 0 sit on the axis."""
    cx, cy = centre
    vertices, rings = [], []
    for r, z in profile:
        if r < 1e-6:
            vertices.append(world(cx, cy, z))
            rings.append([len(vertices) - 1] * segments)
        else:
            start = len(vertices)
            for j in range(segments):
                a = 2 * math.pi * j / segments
                vertices.append(world(cx + r * math.cos(a), cy + r * math.sin(a), z))
            rings.append(list(range(start, start + segments)))
    faces = []
    for a, b in list(zip(rings, rings[1:])) + ([(rings[-1], rings[0])] if closed else []):
        for j in range(segments):
            k = (j + 1) % segments
            quad = [a[j], a[k], b[k], b[j]]
            face = [v for i, v in enumerate(quad) if v not in quad[:i]]
            if len(face) >= 3:
                faces.append(tuple(face))
    return finish_mesh(name, vertices, faces, material)


def cushion(d, wall, rise, edge):
    """Height of a top that rounds over from its edge, `d` in from the edge."""
    t = np.clip(d / edge, 0, 1)
    return wall + rise * np.sqrt(1 - (1 - t) ** 2)


def dome(centre, r, material, z0=4, wall=18, rise=34, edge=70):
    """The record dot: vertical sides and a top that rounds over to a flat middle."""
    near = edge * (1 - np.cos(np.linspace(0, math.pi / 2, 32)))[1:]
    far = np.linspace(edge, r, 16)[1:]
    profile = [(0, 0), (r, 0), (r, wall)] + [(r - d, cushion(d, wall, rise, edge)) for d in np.concatenate([near, far])]
    return lathe("dot", centre, [(p, z + z0) for p, z in profile], material)


def torus(centre, r, width, material, z0=4, wall=14, rise=22):
    """The ring: a band `width` wide round radius `r`, rounded across its top."""
    ri, ro = r - width / 2, r + width / 2
    rho = ri + width * (1 - np.cos(np.linspace(0, math.pi, 64))) / 2
    top = [(p, cushion(min(p - ri, ro - p), wall, rise, width / 2)) for p in rho[::-1]]
    profile = [(ri, 0), (ro, 0)] + top
    return lathe("ring", centre, [(p, z + z0) for p, z in profile], material, closed=True)


# --- Materials, lights and the scene -----------------------------------------------


def linear(hex_):
    def channel(v):
        return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4

    return tuple(channel(int(hex_[i : i + 2], 16) / 255) for i in (1, 3, 5)) + (1.0,)


def material(name, colour, roughness=0.4, metallic=0.0, coat=0.0, emission=None, strength=0.0):
    m = bpy.data.materials.new(name)
    bsdf = m.node_tree.nodes["Principled BSDF"]
    values = {"Base Color": linear(colour), "Roughness": roughness, "Metallic": metallic, "Coat Weight": coat, "Coat Roughness": 0.06}
    if emission:
        values["Emission Color"] = linear(emission)
        values["Emission Strength"] = strength
    for key, value in values.items():
        bsdf.inputs[key].default_value = value
    return m


def ramp(m, bottom, top, low, high, sockets=("Base Color",)):
    """Colour a material from bottom to top between two heights on the tile (y-down units)."""
    nodes, links = m.node_tree.nodes, m.node_tree.links
    geo = nodes.new("ShaderNodeNewGeometry")
    split = nodes.new("ShaderNodeSeparateXYZ")
    remap = nodes.new("ShaderNodeMapRange")
    colours = nodes.new("ShaderNodeValToRGB")
    links.new(geo.outputs["Position"], split.inputs[0])
    links.new(split.outputs["Y"], remap.inputs["Value"])
    remap.inputs["From Min"].default_value = (512 - low) / 100
    remap.inputs["From Max"].default_value = (512 - high) / 100
    colours.color_ramp.elements[0].color = linear(bottom)
    colours.color_ramp.elements[1].color = linear(top)
    links.new(remap.outputs["Result"], colours.inputs["Fac"])
    for socket in sockets:
        links.new(colours.outputs["Color"], nodes["Principled BSDF"].inputs[socket])
    return m


def area(position, power, size, colour="#ffffff"):
    light = bpy.data.lights.new("area", "AREA")
    light.energy = power
    light.size = size
    light.color = linear(colour)[:3]
    obj = bpy.data.objects.new("area", light)
    obj.location = position
    obj.rotation_euler = (-Vector(position)).to_track_quat("-Z", "Y").to_euler()
    bpy.context.collection.objects.link(obj)


def setup():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "METAL"
    prefs.get_devices()
    for device in prefs.devices:
        device.use = True
    scene.cycles.device = "GPU"
    scene.cycles.samples = 192
    scene.cycles.use_denoising = True
    # Standard keeps the brand colours; AgX would grey them.
    scene.view_settings.view_transform = "Standard"

    camera = bpy.data.cameras.new("camera")
    camera.type = "ORTHO"
    camera.ortho_scale = 10.24
    obj = bpy.data.objects.new("camera", camera)
    obj.location = (0, 0, 30)
    bpy.context.collection.objects.link(obj)
    scene.camera = obj

    # The sky the glossy surfaces reflect. The camera doesn't see it.
    scene.world = bpy.data.worlds.new("world")
    background = scene.world.node_tree.nodes["Background"]
    background.inputs["Color"].default_value = linear("#b9bec4")
    background.inputs["Strength"].default_value = 0.45

    area((-6, 5, 5), 700, 2.5)
    area((6, -5, 4), 160, 3.0, "#ffd9d4")
    area((3, 7, 8), 120, 6.0)

    scene.render.resolution_x = scene.render.resolution_y = SIZE
    scene.render.film_transparent = True
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.filepath = str(DISPLAY)


if __name__ == "__main__":
    setup()
    (centre, r, _), (ring_centre, ring_r, ring_width) = circle("dot"), circle("ring")

    charcoal = ramp(material("tile", "#2f3437", roughness=0.45), "#141516", "#3e4549", 1024, 0)
    tile(charcoal)

    silver = material("silver", "#f2f4f6", roughness=0.18, metallic=0.6, coat=0.5)
    torus(ring_centre, ring_r, ring_width, ramp(silver, "#c4cad0", "#ffffff", ring_centre[1] + ring_r, ring_centre[1] - ring_r))

    coral = material("coral", "#ff7369", roughness=0.06, coat=1.0, emission="#ff5a50", strength=0.35)
    dome(centre, r, ramp(coral, "#e5363c", "#ff9a8c", centre[1] + r, centre[1] - r, ("Base Color", "Emission Color")))

    bpy.ops.render.render(write_still=True)
    subprocess.run(["sips", "-Z", str(ADMIN_SIZE), str(DISPLAY), "--out", str(ADMIN)], check=True, capture_output=True)
