"""Renders the StarkFi mark as a machined object: the pictures in landing/hero and the share images.

The outlines are those of landing/favicon.svg. Needs Blender's Python module and shapely:

    uv venv --python 3.11 /tmp/mark
    uv pip install --python /tmp/mark/bin/python "bpy>=4.4,<5" shapely --extra-index-url https://download.blender.org/pypi/
    /tmp/mark/bin/python scripts/render-mark.py --light 0.5 wide-3.png

landing/hero has five positions of the light: 0, 0.25, 0.5, 0.75 and 1. The defaults frame the wide
pictures. The phone ones use --size 1200x1140 --lens 100 --shift -0.085 -0.005. Both are AVIF, quality 78.
"""

import argparse
import math

import bpy
from mathutils import Vector
from shapely.geometry import LineString, Polygon

parser = argparse.ArgumentParser()
parser.add_argument("out")
parser.add_argument("--light", type=float, default=0.5, help="position of the light, from 0 (left) to 1 (right)")
parser.add_argument("--size", default="2560x1600")
parser.add_argument("--lens", type=float, default=67)
parser.add_argument("--shift", type=float, nargs=2, default=(-0.225, 0.02))
parser.add_argument("--samples", type=int, default=320)
args = parser.parse_args()

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene


def material(name, color, metallic, roughness, bump, scale, anisotropic=0.0, specular=0.5):
    """A surface with a fine grain, so that reflections look like metal and not like plastic."""
    result = bpy.data.materials.new(name)
    result.use_nodes = True
    nodes, links = result.node_tree.nodes, result.node_tree.links
    surface = nodes["Principled BSDF"]
    surface.inputs["Base Color"].default_value = (*color, 1)
    surface.inputs["Metallic"].default_value = metallic
    surface.inputs["Anisotropic"].default_value = anisotropic
    surface.inputs["Specular IOR Level"].default_value = specular
    grain = nodes.new("ShaderNodeTexNoise")
    grain.inputs["Scale"].default_value = scale
    grain.inputs["Detail"].default_value = 3
    relief = nodes.new("ShaderNodeBump")
    relief.inputs["Strength"].default_value = bump
    relief.inputs["Distance"].default_value = 0.002
    polish = nodes.new("ShaderNodeMapRange")
    polish.inputs["To Min"].default_value = roughness - 0.05
    polish.inputs["To Max"].default_value = roughness + 0.06
    links.new(nodes.new("ShaderNodeTexCoord").outputs["Object"], grain.inputs["Vector"])
    links.new(grain.outputs["Fac"], relief.inputs["Height"])
    links.new(grain.outputs["Fac"], polish.inputs["Value"])
    links.new(relief.outputs["Normal"], surface.inputs["Normal"])
    links.new(polish.outputs["Result"], surface.inputs["Roughness"])
    return result


def plate(name, outline, height, thickness, bevel, bevel_steps, surface):
    """An outline in the logo's 100 x 100 units, cut from a plate with rounded edges."""
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "2D"
    curve.fill_mode = "BOTH"
    curve.extrude = thickness
    curve.bevel_depth = bevel
    curve.bevel_resolution = bevel_steps
    curve.offset = -bevel
    points = list(outline.exterior.coords)[:-1]
    spline = curve.splines.new("POLY")
    spline.points.add(len(points) - 1)
    for point, (x, y) in zip(spline.points, points):
        point.co = ((x - 50) / 10, (50 - y) / 10, 0, 1)
    spline.use_cyclic_u = True
    curve.materials.append(surface)
    plate = bpy.data.objects.new(name, curve)
    plate.location.z = height
    scene.collection.objects.link(plate)


def aim(thing, position, target):
    thing.location = position
    thing.rotation_euler = (Vector(target) - Vector(position)).to_track_quat("-Z", "Y").to_euler()
    scene.collection.objects.link(thing)


def softbox(position, target, width, height, power):
    light = bpy.data.lights.new("softbox", "AREA")
    light.shape = "RECTANGLE"
    light.size, light.size_y, light.energy = width, height, power
    aim(bpy.data.objects.new("softbox", light), position, target)


def tile_outline(power=4.6, steps=360):
    angles = (2 * math.pi * i / steps for i in range(steps))
    corner = lambda value: 50 + 50 * math.copysign(abs(value) ** (2 / power), value)
    return Polygon([(corner(math.cos(a)), corner(math.sin(a))) for a in angles])


def star_outline(x=68, y=50, reach=16, steps=40):
    tips = [(x, y - reach), (x - reach, y), (x, y + reach), (x + reach, y)]
    points = []
    for (ax, ay), (bx, by) in zip(tips, tips[1:] + tips[:1]):
        for i in range(steps):
            t = i / steps
            a, c, b = (1 - t) ** 2, 2 * (1 - t) * t, t * t
            points.append((a * ax + c * x + b * bx, a * ay + c * y + b * by))
    return Polygon(points).buffer(0.42, quad_segs=8)


black = material("anodized", (0.006, 0.006, 0.0065), 0, 0.42, bump=0.3, scale=60, specular=0.19)
steel = material("steel", (0.78, 0.78, 0.8), 1, 0.2, bump=0.12, scale=70, anisotropic=0.4)
plate("tile", tile_outline(), 0, 0.55, 0.16, 8, black)
plate("arrow", LineString([(26, 34), (44, 50), (26, 66)]).buffer(5.5, quad_segs=24), 0.78, 0.09, 0.055, 6, steel)
plate("star", star_outline(), 0.78, 0.1, 0.032, 4, steel)

# The large softbox behind the tile is what the steel reflects. It carries the light from left to right.
side = 2 * args.light - 1
softbox((3 + 11 * side, 15 - 2.5 * abs(side), 8 + 1.2 * side), (0, 0, 0.6), 15, 2.2, 760)
softbox((-15, 5 * side, 4.5), (0, 0, 0.6), 2.4, 14, 460)
softbox((9 - 4 * side, -9, 17), (0, 0, 0), 5, 5, 150)

world = bpy.data.worlds.new("dark")
world.use_nodes = True
world.node_tree.nodes["Background"].inputs[0].default_value = (0, 0, 0, 1)
scene.world = world

camera = bpy.data.cameras.new("camera")
camera.lens = args.lens
camera.shift_x, camera.shift_y = args.shift
scene.camera = bpy.data.objects.new("camera", camera)
aim(scene.camera, (-8.6, -19, 13.5), (0, 0, 0.2))

cycles = bpy.context.preferences.addons["cycles"].preferences
for backend in ("METAL", "OPTIX", "CUDA", "HIP"):
    try:
        cycles.compute_device_type = backend
    except TypeError:
        continue
    cycles.get_devices()
    for device in cycles.devices:
        device.use = True
    break

scene.render.engine = "CYCLES"
scene.cycles.device = "GPU"
scene.cycles.samples = args.samples
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 8
scene.view_settings.view_transform = "AgX"
scene.view_settings.look = "AgX - Medium High Contrast"
scene.render.resolution_x, scene.render.resolution_y = map(int, args.size.split("x"))
scene.render.image_settings.file_format = "PNG"
scene.render.filepath = bpy.path.abspath(args.out)
bpy.ops.render.render(write_still=True)
