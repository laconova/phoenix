"""Phoenix material preview render (v1.10.2 B).

blender --background --python-exit-code 1 --python material_preview_render.py -- <phoenix_brushes.py> <lib_dir> <name> <out.png>

Builds a small studio scene in an emptied file: a cube BEHIND, a UV sphere (left) and a cone (right) in FRONT of it, all three carrying the
material, a fixed camera slightly above, neutral three-point area lights and a soft grey world. Eevee, 1024x1024, PNG RGB 8-bit.
The material is resolved with the palette's own _mat() - the same resolver an applied preset / library material uses.
Never resets the user's startup state (that would strip the extension wheels). Failure: prints PHOENIX_MATPREV_ERROR: <reason>, exit 1.
"""
import math
import os
import sys

import bpy
from mathutils import Vector

ERR = 'PHOENIX_MATPREV_ERROR:'


def fail(msg):
    print(ERR + ' ' + str(msg).strip().replace('\n', ' ')[:300])
    sys.stdout.flush()
    sys.exit(1)


def wipe():
    """Drop everything the startup file brought (Camera / Cube / Light ...)."""
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for kind in ('meshes', 'materials', 'lights', 'cameras', 'curves', 'worlds', 'collections', 'images'):
        blocks = getattr(bpy.data, kind)
        for block in list(blocks):
            try:
                blocks.remove(block)
            except Exception:
                pass


def load_material(source, lib_dir, name):
    namespace = {'__name__': '__preview__', '__file__': source}
    with open(source, encoding='utf-8-sig') as stream:
        exec(compile(stream.read(), source, 'exec'), namespace)
    namespace['_LIB_DIR'] = lib_dir
    mat = namespace['_mat'](name)
    if mat is None:
        fail('Material not found: ' + name)
    return mat


def smooth(obj):
    for poly in obj.data.polygons:
        poly.use_smooth = True
    mod = obj.modifiers.new('EdgeSplit', 'EDGE_SPLIT')   # keeps the cone's base edge crisp while the sides stay smooth
    mod.split_angle = math.radians(40)


def add_shapes(mat):
    bpy.ops.mesh.primitive_cube_add(size=2.6, location=(0.0, 1.9, 1.3))
    cube = bpy.context.active_object
    cube.name = 'Preview_Cube'
    bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=0.95, location=(-1.25, -0.5, 0.95))
    sphere = bpy.context.active_object
    sphere.name = 'Preview_Sphere'
    smooth(sphere)
    bpy.ops.mesh.primitive_cone_add(vertices=64, radius1=0.95, radius2=0.0, depth=2.0, location=(1.25, -0.5, 1.0))
    cone = bpy.context.active_object
    cone.name = 'Preview_Cone'
    smooth(cone)
    for obj in (cube, sphere, cone):
        obj.data.materials.clear()
        obj.data.materials.append(mat)
    # a neutral stage under the shapes: contact shadows ground them (it carries NOT the material)
    bpy.ops.mesh.primitive_cylinder_add(vertices=96, radius=3.7, depth=0.12, location=(0.0, 0.9, -0.06))
    stage = bpy.context.active_object
    stage.name = 'Preview_Stage'
    grey = bpy.data.materials.new('PreviewStage')
    grey.diffuse_color = (0.55, 0.55, 0.57, 1.0)
    try:
        grey.use_nodes = True
        bsdf = grey.node_tree.nodes.get('Principled BSDF')
        if bsdf is not None:
            bsdf.inputs['Base Color'].default_value = (0.55, 0.55, 0.57, 1.0)
            bsdf.inputs['Roughness'].default_value = 0.85
    except Exception:
        pass
    stage.data.materials.append(grey)


def add_light(name, loc, energy, size, target, color=(1.0, 1.0, 1.0)):
    data = bpy.data.lights.new(name, 'AREA')
    data.color = color
    data.energy = energy
    data.size = size
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    obj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()


def setup_world(scene):
    world = bpy.data.worlds.new('PreviewWorld')
    scene.world = world
    try:
        world.use_nodes = True
    except Exception:
        pass
    bg = world.node_tree.nodes.get('Background') if world.node_tree else None
    if bg is not None:
        bg.inputs['Color'].default_value = (0.22, 0.23, 0.28, 1.0)
        bg.inputs['Strength'].default_value = 1.0
    else:
        world.color = (0.22, 0.23, 0.28)


def setup_render(scene, out):
    for engine in ('BLENDER_EEVEE', 'BLENDER_EEVEE_NEXT'):
        try:
            scene.render.engine = engine
            break
        except TypeError:
            continue
    try:
        scene.eevee.taa_render_samples = 32
    except Exception:
        pass
    scene.render.resolution_x = 1024
    scene.render.resolution_y = 1024
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.dither_intensity = 1.5   # a little dither: no banding in the smooth shading
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.image_settings.color_depth = '8'
    try:
        scene.view_settings.view_transform = 'Standard'
        scene.view_settings.look = 'None'
    except Exception:
        pass
    scene.render.filepath = out


def main():
    source, lib_dir, name, out = sys.argv[sys.argv.index('--') + 1:][:4]
    wipe()
    mat = load_material(source, lib_dir, name)
    scene = bpy.context.scene
    add_shapes(mat)
    target = (0.0, 0.2, 1.25)
    add_light('Key', (4.5, -5.0, 6.0), 1000, 4.0, target, (1.0, 0.94, 0.85))   # warm key, cool fill: a little colour variety in the shading
    add_light('Fill', (-6.0, -4.0, 3.0), 170, 5.0, target, (0.8, 0.88, 1.0))
    add_light('Rim', (0.0, 6.0, 6.0), 300, 4.0, target, (0.9, 0.95, 1.0))
    cam_data = bpy.data.cameras.new('PreviewCam')
    cam_data.lens = 58
    cam = bpy.data.objects.new('PreviewCam', cam_data)
    scene.collection.objects.link(cam)
    cam.location = (0.0, -7.8, 3.6)
    cam.rotation_euler = (Vector(target) - Vector(cam.location)).to_track_quat('-Z', 'Y').to_euler()
    scene.camera = cam
    setup_world(scene)
    setup_render(scene, out)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    bpy.ops.render.render(write_still=True)
    if not os.path.exists(out):
        fail('Blender wrote no image')


try:
    main()
except SystemExit:
    raise
except Exception as exc:
    fail(exc)
