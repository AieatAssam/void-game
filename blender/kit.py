"""Composite parts shared by several assets (wheels, vehicles, windows, trees)."""
from lib import *
from lib import _obj


def wheel(name, r, w, x, y, z=None, tire='ink', hub='chrome', detail=True):
    """Wheel with axle along Y centered at (x, y, z). Returns parts list."""
    z = r if z is None else z
    rot = (math.pi / 2, 0, 0)
    side = 1 if y >= 0 else -1
    n = 28 if detail else 18
    out = [cyl(name, r, w, loc=(x, y + w / 2, z), color=tire, rot=rot, bev=r * 0.28, seg=n, bseg=3 if detail else 2),
           cyl(name + 'h', r * 0.52, w * 1.08, loc=(x, y + w * 0.54, z), color=hub, rot=rot, seg=20 if detail else 12, bev=r * 0.1, bseg=3 if detail else 1),
           cyl(name + 'cap', r * 0.18, w * 1.16, loc=(x, y + w * 0.58, z), color='white', rot=rot, seg=12, bev=r * 0.05)]
    if r > 0.15 and detail:  # tread blocks + hub bolts on anything bigger than a toy-dog wheel
        for k in range(14):
            a = k * 2 * math.pi / 14
            out.append(box(f'{name}t{k}', (r * 0.2, w * 0.9, r * 0.08), loc=(x + math.cos(a) * r * 0.98, y, z + math.sin(a) * r * 0.98),
                           color=tire, bev=r * 0.03, seg=1, rot=(0, -a + math.pi / 2, 0)))
        for k in range(5):
            a = k * 2 * math.pi / 5
            out.append(sphere(f'{name}b{k}', r * 0.05, loc=(x + math.cos(a) * r * 0.34, y + side * w * 0.56, z + math.sin(a) * r * 0.34), color='steel', seg=8))
    return out


def wheels(L, W, r, w, xs=None, tire='ink', hub='chrome', detail=True):
    xs = xs or (L * 0.32, -L * 0.32)
    out = []
    for i, x in enumerate(xs):
        for s in (-1, 1):
            out += wheel(f'w{i}{s}', r, w, x, s * (W / 2 - w * 0.35), tire=tire, hub=hub, detail=detail)
    return out


def toy_wheel(name, r, w, x, y, z=None, tire='ink', hub='pearl', cap='steel', spokes=5, whitewall=None, seg=20):
    """Die-cast toy wheel, one closed lathe per wheel: fat rounded tyre and a dished hub whose spokes are *painted* faces.
    Nothing loose sits on it (tread blocks, bolts and spoke boxes are the parts that outlive the body when a LOD is
    decimated and turn into rows of black dots). Axle along Y, outer face away from the centreline."""
    z = r if z is None else z
    side = 1 if y >= 0 else -1
    n = 4 * spokes if spokes else seg
    h = w / 2
    prof = [(0, -h * 0.8), (r * 0.8, -h), (r * 0.96, -h * 0.72), (r, -h * 0.3), (r, h * 0.35), (r * 0.95, h * 0.78),
            (r * 0.84, h), (r * 0.7, h * 0.98), (r * 0.64, h * 0.78), (r * 0.3, h * 0.72), (r * 0.24, h * 0.98), (0, h * 1.04)]
    bm = bmesh.new()
    rings = [[bm.verts.new((rr * math.cos(2 * math.pi * i / n), rr * math.sin(2 * math.pi * i / n), zz)) for i in range(n)] if rr
             else [bm.verts.new((0, 0, zz))] for rr, zz in prof]
    cols = []
    for k, (p, q_) in enumerate(zip(rings, rings[1:])):
        for i in range(n):
            j = (i + 1) % n
            if len(p) == 1:
                f = (p[0], q_[j], q_[i])
            elif len(q_) == 1:
                f = (p[i], p[j], q_[0])
            else:
                f = (p[i], p[j], q_[j], q_[i])
            bm.faces.new(f)
            c = tire if k < 6 else hub if k == 7 else cap if k >= 9 else (tire if spokes and i % 4 == 3 else hub)
            cols.append((whitewall or tire) if k == 6 else c)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ob = _obj(name, bm, None, (x, y, z), (-side * math.pi / 2, 0, 0))
    return [paint_list(ob, cols)]


def paint_list(ob, cols):
    """Colour each face from a list (faces in build order): flush colour bands, no extra geometry."""
    uv = ob.data.uv_layers.get('UVMap') or ob.data.uv_layers.new(name='UVMap')
    for p, c in zip(ob.data.polygons, cols):
        u = uv_of(c)
        for li in p.loop_indices:
            uv.data[li].uv = u
    return ob


def loft(name, rings, color_fn, caps=('ink', 'ink')):
    """Skin a list of equal-length closed rings [(x, y, z)...]. color_fn(i, j) -> swatch of the quad between ring i and
    i+1, segment j. One watertight shell with painted zones, so LODs keep the silhouette and the colours together."""
    bm = bmesh.new()
    vs = [[bm.verts.new(v) for v in r] for r in rings]
    n, cols = len(rings[0]), []
    for i in range(len(rings) - 1):
        for j in range(n):
            bm.faces.new((vs[i][j], vs[i][(j + 1) % n], vs[i + 1][(j + 1) % n], vs[i + 1][j]))
            cols.append(color_fn(i, j))
    for ring, c in ((vs[0], caps[0]), (vs[-1], caps[1])):
        if c:
            bm.faces.new(ring)
            cols.append(c)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return paint_list(_obj(name, bm, None, (0, 0, 0), (0, 0, 0)), cols)


def shell_x(name, x0, x1, prof, skin, cuts=(), rnd=0.2, caps=('ink', 'ink'), bulge=None):
    """Rounded coach body, a loft along x. prof: half section [(y, z)...] from the bottom centre-side up to the top; the
    last point sits on the centreline. skin(x, k) -> swatch for segment k at x. rnd: end rounding radius.
    bulge(x) -> extra half-width (canvas ribs)."""
    ends = [(0, 1.0), (0.07, 0.62), (0.29, 0.29), (0.62, 0.07), (1.0, 0.0)]
    xs = sorted([(x0 + rnd * a, b) for a, b in ends] + [(x1 - rnd * a, b) for a, b in ends] + [(x, 0) for x in cuts if x0 + rnd < x < x1 - rnd])
    zlo, zhi = min(z for _, z in prof), max(z for _, z in prof)
    rings = []
    for x, k in xs:
        i, g = rnd * k, bulge(x) if bulge else 0
        half = [(max(0.0, y - i + g) if y else 0, min(max(z, zlo + i), zhi - i) + (g if z > zlo + 0.2 else 0)) for y, z in prof]
        rings.append([(x, y, z) for y, z in half] + [(x, -y, z) for y, z in reversed(half[:-1])])
    n, h = len(rings[0]), len(prof) - 1
    return loft(name, rings, lambda i, j: 'ink' if j == n - 1 else skin((xs[i][0] + xs[i + 1][0]) / 2, j if j < h else n - 2 - j), caps=caps)


def shell_z(name, levels, skin, xm=None, corner=0.17, caps=(None, 'cream')):
    """Cab or greenhouse, a loft up z. levels: [(z, x_rear, x_front, half_width)...]. skin(i, k) -> swatch between level i and
    i+1; k = 0 front, 1-3 front corner, 4 front side pane, 5 pillar, 6 rear side pane, 7-9 rear corner, 10 back."""
    d, c = corner, corner * 0.44
    rings = []
    for z, a, b, w in levels:
        e = (a + b) / 2 if xm is None else xm
        half = [(b, 0), (b, w - d), (b - 0.12 * d, w - c), (b - c, w - 0.12 * d), (b - d, w), (e + 0.05, w), (e - 0.05, w), (a + d, w),
                (a + c, w - 0.12 * d), (a + 0.12 * d, w - c), (a, w - d), (a, 0)]
        rings.append([(x, y, z) for x, y in half + [(x, -y) for x, y in reversed(half[1:-1])]])
    n = len(rings[0])
    return loft(name, rings, lambda i, j: skin(i, j if j < 11 else n - 1 - j), caps=caps)


def car_top(H=0.62, ch=0.6, r=0.42):
    """Roof height of car() - roof racks, light bars and signs sit exactly on it (no floating, no clipping)."""
    return r * 0.7 + H + ch


def car(L, W, body, roof=None, glass='glass', cabin=0.52, cabin_x=-0.15, H=0.62, ch=0.6, r=0.42, trim='pearl', sill='ink',
        hub='pearl', cap=None, whitewall=None, side=None, deck=None, cuts=(), deck_y=(), mirror=None, tyre=None, nose=0.05, rake=None):
    """Toy car. The body is one lofted shell (tucked nose and tail, fat fenders, waisted doors) and the greenhouse another;
    windows, sills, stripes and checkers are painted faces, never slivers sitting on the paint: anything thinner than
    ~4 cm is about a pixel at game distance and flickers into dark dots.
      side(x, k) -> swatch or None: door faces, k = 0 lower / 1 upper band. deck(x, y) -> swatch or None: bonnet and boot.
      cuts / deck_y: extra x stations / deck lines to paint against. tyre: tyre radius if it isn't r. nose: how far the bonnet drops. rake: windscreen / rear
      glass slope in metres. Returns parts."""
    z0, roof = r * 0.7, roof or body
    zd, wx = z0 + H, L * 0.32
    xf, xr = L * (cabin_x + cabin / 2), L * (cabin_x - cabin / 2)

    # ---- body: rounded ring sections along x
    ends = [(0, 0.17, 0.17), (0.045, 0.085, 0.09), (0.13, 0.03, 0.035), (0.27, 0.0, 0.0)]  # (inset x, y, z) of the nose rounding
    xs = [(-L / 2 + d, a, b) for d, a, b in ends] + [(L / 2 - d, a, b) for d, a, b in ends]
    for x in (*cuts, -wx - r, -wx, -wx + r * 1.25, 0, wx - r * 1.25, wx):
        if all(abs(x - s[0]) > 0.035 for s in xs):
            xs.append((x, 0.0, 0.0))
    xs.sort()
    dy = sorted(deck_y, reverse=True)
    rings = []
    for x, iy, iz in xs:
        waist = 0.05 * max(0.0, 1 - (x / (wx - r * 0.4)) ** 2)  # doors tuck in between the fenders
        w, zt = W / 2 - iy - waist, zd - iz - nose * max(0.0, (x - xf) / (L / 2 - xf)) ** 1.5
        zb = z0 + iz * 0.8
        h = zt - zb
        half = [(w - 0.16, zb), (w - 0.03, zb + 0.03), (w, zb + h * 0.2), (w, zb + h * 0.46), (w - 0.012, zb + h * 0.72),
                (w - 0.055, zt - 0.05), (w - 0.14, zt)] + [(min(y, w - 0.2), zt + 0.012) for y in dy] + [(0, zt + 0.02)]
        rings.append([(x, y, z) for y, z in half] + [(x, -y, z) for y, z in reversed(half[:-1])])
    m, nh = len(rings[0]), 7 + len(dy)

    def skin(i, j):
        x = (xs[i][0] + xs[i + 1][0]) / 2
        k = j if j < nh else m - 2 - j if j < m - 1 else -1  # mirrored segment index
        if k in (-1, 0):
            return 'ink'
        if k == 1:
            return sill
        if k in (2, 3):
            return (side and side(x, k - 2)) or body
        if k >= 6:
            ys = [W / 2 - 0.14, *dy, 0]
            return (deck and deck(x, (ys[k - 6] + ys[k - 5]) / 2)) or body
        return body
    p = [loft('body', rings, skin, caps=(body, body))]

    # ---- greenhouse: rings go round the cabin, bottom to top; glass is the faces between the pillars
    wb, wt = W * 0.43, W * 0.36
    rake_f, rake_r = rake or (ch * 0.58, ch * 0.45)  # (steeper than the 55 deg camera: a pane seen edge-on is a dotted line)
    xm = (xf + xr) / 2 - 0.05

    def outline(t, grow=0.0):
        a, b, w = xr + rake_r * t - grow, xf - rake_f * t + grow, wb + (wt - wb) * t + grow
        c, d = 0.075, 0.17
        e = xm + 0.12 * t
        half = [(b, 0), (b, w - d), (b - 0.02, w - c), (b - c, w - 0.02), (b - d, w), (e + 0.05, w), (e - 0.05, w), (a + d, w),
                (a + c, w - 0.02), (a + 0.02, w - c), (a, w - d), (a, 0)]
        return half + [(x, -y) for x, y in reversed(half[1:-1])]
    zb = zd - 0.05
    cab = []
    for t, grow in ((0.0, 0.0), (0.16, 0.0), (0.84, 0.0), (0.93, 0.012), (0.985, -0.03), (1.0, -0.12)):
        cab.append([(x, y, zb + (zd + ch - zb) * t) for x, y in outline(t, grow)])
    n = len(cab[0])
    p.append(loft('cabin', cab, lambda i, j: glass if i == 1 and (j if j < 11 else n - 1 - j) in (0, 4, 6, 10) else roof, caps=(None, roof)))

    # ---- fat trims: one bumper each end, grille, lamps, mirrors, handles
    for s in (1, -1):
        p += [box(f'bump{s}', (0.24, W * 0.94, 0.2), loc=(s * L / 2, 0, z0 + 0.12), color=trim, bev=0.07, seg=2),
              box(f'plate{s}', (0.05, 0.46, 0.15), loc=(s * (L / 2 + 0.1175), 0, z0 + 0.12), color='white', bev=0.02, seg=1),
              box(f'lamp{s}', (0.12, 0.42, 0.15), loc=(-L / 2 + 0.05, s * W * 0.31, z0 + H * 0.6), color='siren_red', bev=0.045, seg=1),
              cyl(f'bez{s}', 0.17, 0.1, loc=(L / 2 - 0.05, s * W * 0.32, z0 + H * 0.58), color=trim, rot=(0, math.pi / 2, 0), seg=16, bev=0.03, bseg=1),
              sphere(f'hl{s}', 0.125, loc=(L / 2 + 0.04, s * W * 0.32, z0 + H * 0.58), color='glow', seg=14, scale=(0.5, 1, 1)),
              box(f'mirror{s}', (0.13, 0.26, 0.14), loc=(xf - 0.2, s * (W / 2 + 0.06), zd + 0.03), color=mirror or body, bev=0.045, seg=1),
              box(f'handle{s}', (0.2, 0.05, 0.055), loc=(xm + 0.22, s * (W / 2 - 0.035), z0 + H * 0.7), color=trim, bev=0.015, seg=1)]
        for x in (wx, -wx):
            p.append(torus(f'arch{s}{x}', r * 1.1, 0.065, loc=(x, s * (W / 2 - 0.02), r), color=body, seg=26, rseg=6, rot=(math.pi / 2, 0, 0),
                           arc=(0.12, math.pi - 0.12)))
            p += toy_wheel(f'wheel{s}{x}', tyre or r, 0.34, x, s * (W / 2 - 0.1), z=r, hub=hub, cap=cap or trim, whitewall=whitewall)
    p += [box('grille', (0.08, W * 0.38, H * 0.3), loc=(L / 2, 0, z0 + H * 0.56), color='ink', bev=0.03, seg=1),
          box('cowl', (0.14, W * 0.62, 0.03), loc=(xf + 0.075, 0, zd + 0.005), color='ink', bev=0.012, seg=1),
          cyl('exhaust', 0.055, 0.2, loc=(-L / 2, -W * 0.3, z0 + 0.02), color='steel', rot=(0, -math.pi / 2, 0), seg=10, bev=0),
          cyl('antenna', 0.024, 0.45, loc=(xr + rake_r + 0.12, wt - 0.14, zd + ch - 0.02), r2=0.014, color='ink', seg=6, bev=0)]
    return p


def window_grid(cx, cy, z0, w, h, cols, rows, gap_x, gap_z, face, color='glow', frame='white', depth=0.12):
    """Windows on a facade. face: '+x','-x','+y','-y' at coordinate cx or cy. Returns parts."""
    out = []
    for i in range(cols):
        for j in range(rows):
            off = (i - (cols - 1) / 2) * (w + gap_x)
            z = z0 + j * (h + gap_z)
            if face[1] == 'x':
                sgn = 1 if face[0] == '+' else -1
                loc, size = (cx + sgn * depth / 2, cy + off, z), (depth, w, h)
                fl, fs = (cx + sgn * depth * 0.6, cy + off, z - h / 2 - 0.06), (depth * 1.6, w + 0.16, 0.1)
            else:
                sgn = 1 if face[0] == '+' else -1
                loc, size = (cx + off, cy + sgn * depth / 2, z), (w, depth, h)
                fl, fs = (cx + off, cy + sgn * depth * 0.6, z - h / 2 - 0.06), (w + 0.16, depth * 1.6, 0.1)
            out.append(box(f'win{face}{i}{j}', size, loc=loc, color=color, bev=0.03, seg=1))
            out.append(box(f'sill{face}{i}{j}', fs, loc=fl, color=frame, bev=0.03, seg=1))
    return out


def blob(name, r, loc, color, seed=0, amp=0.16, scale=(1, 1, 1), seg=16):
    """Lumpy foliage cluster: a sphere pushed in and out by smooth noise, so canopies read as leaf masses."""
    from mathutils import noise, Vector as V
    ob = sphere(name, r, loc=loc, color=color, seg=seg, scale=scale)
    off = V((seed * 3.1, seed * 1.7, seed * 2.3))
    for v in ob.data.vertices:
        n = v.co.normalized()
        v.co += n * r * amp * noise.noise(v.co / r * 1.6 + off)
    return ob


def lolly_tree(scale=1.0, trunk='wood', leaf=('foliage', 'foliage_lt'), seed=0, roots=1.1):
    """Park tree: flared trunk forking into branches, clustered lumpy canopy (dark underneath, sunlit on top),
    and a root system spreading `roots` m wide *below* ground. The ground hides it; the hole's void reveals it,
    and its spread is what the hole must be wide enough to take (finish(tier=roots, below=True))."""
    import random
    rnd = random.Random(seed)
    s = scale
    p = [lathe('trunk', [(0.0, -0.05), (0.3 * s, -0.05), (0.3 * s, 0.02), (0.2 * s, 0.2 * s), (0.15 * s, 0.8 * s),
                         (0.13 * s, 1.35 * s), (0.0, 1.45 * s)], color=trunk, seg=16)]
    tops = []
    for i in range(3):  # fork into three limbs that disappear into the canopy
        a = i * 2 * math.pi / 3 + rnd.random() * 0.6
        mid = (math.cos(a) * 0.3 * s, math.sin(a) * 0.3 * s, 1.75 * s)
        top = (math.cos(a) * 0.62 * s, math.sin(a) * 0.62 * s, 2.2 * s)
        p += [tube(f'limb{i}', (0, 0, 1.2 * s), mid, r=0.1 * s, color=trunk, seg=10),
              tube(f'twig{i}', mid, top, r=0.065 * s, color=trunk, seg=8)]
        tops.append(top)
    # canopy: a low dark ring, a mid ring and a sunlit crown, all lumpy and overlapping
    k = 0
    for ring, n, rad, z, rr, col in ((0, 6, 0.85, 1.95, 0.62, leaf[0]), (1, 6, 0.6, 2.45, 0.62, leaf[1]), (2, 3, 0.25, 2.95, 0.55, leaf[1])):
        for i in range(n):
            a = i * 2 * math.pi / n + ring * 0.5 + rnd.random() * 0.4
            r = rr * (0.85 + rnd.random() * 0.3) * s
            p.append(blob(f'leaf{k}', r, (math.cos(a) * rad * s, math.sin(a) * rad * s, (z + rnd.random() * 0.2) * s),
                          col, seed=seed * 31 + k, scale=(1, 1, 0.82)))
            k += 1
    p.append(blob('core', 0.95 * s, (0, 0, 2.35 * s), leaf[0], seed=seed + 99))
    for i in range(6):  # blossom/fruit accents sitting on the canopy surface
        a = rnd.random() * 2 * math.pi
        p.append(sphere(f'dot{i}', 0.07 * s, loc=(math.cos(a) * 1.12 * s, math.sin(a) * 1.12 * s, (2.1 + rnd.random() * 0.6) * s),
                        color='pink' if seed % 2 else 'butter', seg=8))
    # roots: surface flare knuckles, then tapering roots diving outward to `roots` m, with side rootlets
    R = roots
    for i in range(7):
        a = i * 2 * math.pi / 7 + rnd.random() * 0.4
        c, sn = math.cos(a), math.sin(a)
        pt = lambda d, z: (c * d, sn * d, z)
        p.append(sphere(f'knuckle{i}', 0.13 * s, loc=pt(0.3 * s, 0.02), color=trunk, seg=10, scale=(2.2, 1, 0.55), rot=(0, 0, a)))
        a0, a1, a2, a3 = pt(0.2 * s, 0.0), pt(0.45 * R, -0.18 * R), pt(0.78 * R, -0.3 * R), pt(R, -0.34 * R)
        p += [tube(f'root{i}a', a0, a1, r=0.1 * s, color=trunk, seg=8),
              tube(f'root{i}b', a1, a2, r=0.065 * s, color=trunk, seg=8),
              tube(f'root{i}c', a2, a3, r=0.035 * s, color=trunk, seg=6)]
        for j, side in enumerate((-1, 1)):  # rootlets
            b = a + side * 0.55
            tip = (math.cos(b) * 0.72 * R, math.sin(b) * 0.72 * R, -0.42 * R)
            p.append(tube(f'rootlet{i}{j}', a1, tip, r=0.03 * s, color=trunk, seg=6))
    return p


def grid(name, w, d, nx, ny, z=0.0, color_fn=None, loc=(0, 0, 0)):
    """Flat quad grid w x d centered at origin (top at z). color_fn(i, j) -> swatch name."""
    vs, fs = [], []
    for j in range(ny + 1):
        for i in range(nx + 1):
            vs.append((-w / 2 + w * i / nx, -d / 2 + d * j / ny, z))
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i
            fs.append((a, a + 1, a + nx + 2, a + nx + 1))
    ob = mesh(name, vs, fs, 'cream', loc)
    if color_fn:
        uv = ob.data.uv_layers['UVMap']
        for k, p in enumerate(ob.data.polygons):
            u = uv_of(color_fn(k % nx, k // nx))
            for li in p.loop_indices:
                uv.data[li].uv = u
    for p in ob.data.polygons:
        if p.normal.z < 0:
            p.flip()
    return ob


TILE = 40.0
BLOCK = 30.0  # road is (TILE - BLOCK) wide between blocks; each tile holds half of it on every edge


def tile_base():
    """Road half-ring + curb + sidewalk for a 40m tile. Returns parts; block top is at z=0.18."""
    h = TILE / 2
    p = [grid('road', TILE, TILE, 1, 1, color_fn=lambda i, j: 'asphalt'),
        ]
    # Curb: a raised concrete ring under the sidewalk (not a full slab, so sunken interiors stay open).
    cw = 3.3
    for k, (sx, sy, cx, cy) in enumerate(((BLOCK + 0.6, cw, 0, (BLOCK + 0.6 - cw) / 2), (BLOCK + 0.6, cw, 0, -(BLOCK + 0.6 - cw) / 2),
                                          (cw, BLOCK + 0.6 - 2 * cw + 0.2, (BLOCK + 0.6 - cw) / 2, 0), (cw, BLOCK + 0.6 - 2 * cw + 0.2, -(BLOCK + 0.6 - cw) / 2, 0))):
        p.append(box(f'curb{k}', (sx, sy, 0.16), loc=(cx, cy, 0.08), color='concrete', bev=0.05, seg=2))
    # Sidewalk is a 3m ring around the block. The interior belongs to each tile (lot, lawn, canal, beach...),
    # so sunken features like the canal are never paved over.
    w = 3.0
    for k, (sx, sy, cx, cy) in enumerate(((BLOCK, w, 0, (BLOCK - w) / 2), (BLOCK, w, 0, -(BLOCK - w) / 2),
                                          (w, BLOCK - 2 * w, (BLOCK - w) / 2, 0), (w, BLOCK - 2 * w, -(BLOCK - w) / 2, 0))):
        p.append(grid(f'walk{k}', sx, sy, 1, 1, z=0.162, color_fn=lambda i, j: 'cream', loc=(cx, cy, 0)))
    for rot in range(4):
        m = Matrix.Rotation(rot * math.pi / 2, 4, 'Z')
        parts = []
        for k in range(8):  # center-line dashes, half of a shared line
            parts.append(box(f'dash{rot}{k}', (0.3, 2.2, 0.02), loc=(h, -16.1 + k * 4.6, 0.01), color='white', bev=0.02, seg=1))  # centred on the shared edge, mirror-symmetric
        for end in (-1, 1):  # zebra crossings just before each junction (never overlapping the other road's)
            for k in range(4):
                parts.append(box(f'zeb{rot}{end}{k}', (0.55, 2.6, 0.02), loc=(BLOCK / 2 + 0.8 + k * 1.15, end * (BLOCK / 2 - 2.2), 0.01),
                                 color='white', bev=0.01, seg=1))
        parts.append(cyl(f'manhole{rot}', 0.5, 0.03, loc=(h - 2.5, 7 * (1 if rot % 2 else -1), 0), color='steel', seg=20, bev=0.01))
        bpy.context.view_layer.update()
        for o in parts:
            o.matrix_world = m @ o.matrix_world
        p += parts
    return p


def parapet(D, W, z, h=0.45, t=0.3, color='white'):
    """Hollow roof parapet (a ring, not a slab - so the roof inside shows)."""
    out = []
    for k, (sx, sy, cx, cy) in enumerate(((D + t, t, 0, (W + t) / 2 - t / 2), (D + t, t, 0, -(W + t) / 2 + t / 2),
                                          (t, W, (D + t) / 2 - t / 2, 0), (t, W, -(D + t) / 2 + t / 2, 0))):
        out.append(box(f'par{k}', (sx, sy, h), loc=(cx, cy, z + h / 2), color=color, bev=0.06, seg=2))
    return out


def rooftop(D, W, z, seed=0, solar=True):
    """Top-down richness for flat roofs: gravel deck, skylights, solar panels, vents, pipes, hatch."""
    import random
    r = random.Random(seed)
    out = [box('deck', (D - 0.2, W - 0.2, 0.08), loc=(0, 0, z + 0.04), color='concrete', bev=0.02, seg=1)]
    for k in range(r.randint(1, 3)):  # skylights
        x, y = r.uniform(-D / 2 + 1.2, D / 2 - 1.2), r.uniform(-W / 2 + 1.2, W / 2 - 1.2)
        out += [box(f'skyf{k}', (1.3, 0.9, 0.18), loc=(x, y, z + 0.17), color='white', bev=0.04),
                box(f'skyg{k}', (1.1, 0.7, 0.06), loc=(x, y, z + 0.28), color='glass', bev=0.02)]
    if solar:
        x0 = r.uniform(-D / 2 + 1.5, 0)
        for i in range(3):
            for j in range(2):
                out += [box(f'sol{i}{j}', (0.9, 0.55, 0.04), loc=(x0 + i * 1.0, -W / 2 + 1.2 + j * 0.65, z + 0.35), color='navy', bev=0.01, seg=1, rot=(0.3, 0, 0)),
                        box(f'solf{i}{j}', (0.94, 0.04, 0.05), loc=(x0 + i * 1.0, -W / 2 + 1.2 + j * 0.65 - 0.27, z + 0.28), color='chrome', bev=0, seg=1)]
    for k in range(r.randint(2, 4)):  # mushroom vents
        x, y = r.uniform(-D / 2 + 0.8, D / 2 - 0.8), r.uniform(-W / 2 + 0.8, W / 2 - 0.8)
        out += [cyl(f'vent{k}', 0.12, 0.35, loc=(x, y, z + 0.08), color='steel', seg=12, bev=0.02),
                cyl(f'ventc{k}', 0.22, 0.08, loc=(x, y, z + 0.43), color='steel', seg=14, bev=0.02)]
    px = r.uniform(-D / 2 + 1, D / 2 - 1)
    out += [cyl('pipe', 0.07, W * 0.6, loc=(px, W * 0.3, z + 0.2), color='steel', rot=(math.pi / 2, 0, 0), seg=10, bev=0.01),
            box('hatch', (0.9, 0.9, 0.25), loc=(D / 2 - 1.2, W / 2 - 1.2, z + 0.12), color='asphalt_lt', bev=0.05)]
    return out


# ---------- variety-pack helpers ----------
def rope(name, a, b, sag=0.3, r=0.02, color='ink', segs=6):
    """Catenary-ish rope from a to b sagging by `sag` m (chain of tubes). Returns parts."""
    a, b = Vector(a), Vector(b)
    pts = []
    for i in range(segs + 1):
        t = i / segs
        p = a.lerp(b, t)
        p.z -= sag * 4 * t * (1 - t)
        pts.append(p)
    return [tube(f'{name}{i}', pts[i], pts[i + 1], r=r, color=color, seg=6) for i in range(segs)] + \
           [sphere(f'{name}k{i}', r, loc=pts[i], color=color, seg=6) for i in range(1, segs)]


def bunting(name, a, b, n=8, colors=('red', 'butter', 'sky', 'mint', 'pink'), sag=0.35, size=0.28):
    """String of triangular pennants between a and b. Returns parts."""
    a, b = Vector(a), Vector(b)
    p = rope(name + 'r', a, b, sag=sag, r=0.012, color='white', segs=max(4, n // 2))
    d = (b - a)
    side = Vector((-d.y, d.x, 0)).normalized() if d.xy.length > 1e-4 else Vector((1, 0, 0))
    along = d.normalized()
    for i in range(n):
        t = (i + 0.5) / n
        c = a.lerp(b, t)
        c.z -= sag * 4 * t * (1 - t)
        h = size * 0.5
        v0, v1, v2 = c - along * h, c + along * h, c - Vector((0, 0, size * 1.1))
        th = side * 0.008
        p.append(mesh(f'{name}f{i}', [v0 - th, v1 - th, v2 - th, v0 + th, v1 + th, v2 + th],
                      [(0, 1, 2), (3, 5, 4), (0, 3, 4, 1), (1, 4, 5, 2), (2, 5, 3, 0)], color=colors[i % len(colors)]))
    return p


def rivets(name, a, b, n, r=0.02, color='chrome'):
    """Row of rivet/bolt heads from a to b. Returns parts."""
    a, b = Vector(a), Vector(b)
    return [sphere(f'{name}{i}', r, loc=a.lerp(b, i / max(1, n - 1)), color=color, seg=6, scale=(1, 1, 0.6)) for i in range(n)]


def scallops(name, cx, cy, sx, sy, z, r=0.16, color='white'):
    """Scalloped skirt trim around a rectangle (half-spheres along the edges). Returns parts."""
    p = []
    for side, (x0, y0, x1, y1) in enumerate(((cx - sx / 2, cy - sy / 2, cx + sx / 2, cy - sy / 2), (cx + sx / 2, cy - sy / 2, cx + sx / 2, cy + sy / 2),
                                            (cx + sx / 2, cy + sy / 2, cx - sx / 2, cy + sy / 2), (cx - sx / 2, cy + sy / 2, cx - sx / 2, cy - sy / 2))):
        L = math.hypot(x1 - x0, y1 - y0)
        n = max(2, int(L / (r * 1.9)))
        for i in range(n):
            t = (i + 0.5) / n
            p.append(sphere(f'{name}{side}_{i}', r, loc=(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z), color=color, seg=8, scale=(1, 1, 0.8)))
    return p


def checker(name, x, y, z, w, h, n, axis='x', colors=('ink', 'white'), depth=0.04):
    """Checkered band (finish-line / flag strip), n squares along `axis`, 2 rows. Returns parts."""
    p = []
    s = w / n
    for i in range(n):
        for j in range(2):
            c = colors[(i + j) % 2]
            if axis == 'x':
                p.append(box(f'{name}{i}{j}', (s, depth, h / 2), loc=(x - w / 2 + s * (i + 0.5), y, z + h / 4 + j * h / 2), color=c, bev=0, seg=1))
            else:
                p.append(box(f'{name}{i}{j}', (depth, s, h / 2), loc=(x, y - w / 2 + s * (i + 0.5), z + h / 4 + j * h / 2), color=c, bev=0, seg=1))
    return p


def tag(ob, pack, **extra):
    """Mark an exported root as belonging to a content pack (+ any extra metadata)."""
    ob['pack'] = pack
    for k, v in extra.items():
        ob[k] = v
    return ob


def hip_roof(name, d, w, h, loc=(0, 0, 0), color='roof_tile', bev=0.08):
    """Hipped roof over a d (x) by w (y) footprint: four slopes up to a ridge along the longer side."""
    if w >= d:
        r = (w - d) / 2
        v = [(-d / 2, -w / 2, 0), (d / 2, -w / 2, 0), (d / 2, w / 2, 0), (-d / 2, w / 2, 0), (0, -r, h), (0, r, h)]
        f = [(0, 1, 4), (2, 3, 5), (1, 2, 5, 4), (3, 0, 4, 5), (3, 2, 1, 0)]
    else:
        r = (d - w) / 2
        v = [(-d / 2, -w / 2, 0), (d / 2, -w / 2, 0), (d / 2, w / 2, 0), (-d / 2, w / 2, 0), (-r, 0, h), (r, 0, h)]
        f = [(1, 2, 5), (3, 0, 4), (0, 1, 5, 4), (2, 3, 4, 5), (3, 2, 1, 0)]
    ob = mesh(name, v, f, color, loc)
    return bevel(ob, bev, 2) if bev else ob


def poly_prism(name, pts, z0, z1, color='steel', loc=(0, 0, 0), bev=0.0):
    """Extrude an XY outline (CCW) from z0 to z1 (ship hulls, wings, plates)."""
    n = len(pts)
    v = [(x, y, z0) for x, y in pts] + [(x, y, z1) for x, y in pts]
    f = [tuple(range(n - 1, -1, -1)), tuple(range(n, 2 * n))]
    f += [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    ob = mesh(name, v, f, color, loc)
    return bevel(ob, bev, 1) if bev else ob


def mirror_pts(half):
    """[(x, y>=0)...] stern->bow along +y side -> closed symmetric outline."""
    return [(x, -y) for x, y in half] + [(x, y) for x, y in reversed(half)]


def blk(name, size, loc, color, bev=0, rot=(0, 0, 0)):
    """Cheap box: no bevel unless asked (12 tris)."""
    return box(name, size, loc=loc, color=color, bev=bev, seg=1, rot=rot)


def empty(name, loc, root):
    e = bpy.data.objects.new(name, None)
    coll().objects.link(e)
    e.location = loc
    e.empty_display_size = 1.0
    parent(e, root)
    return e
