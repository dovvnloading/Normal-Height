"""Analytical and independent stencil checks, runnable without Blender."""

from pathlib import Path
import sys

import numpy as np

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent / "normal_height_world"))
    from normals import terrain_normals
else:
    from normal_height_world.normals import terrain_normals


def reference_normals(heights, dx, dz, wrap_x, wrap_z):
    """Independent scalar oracle, using a lattice of unique periodic samples."""
    nz, nx = heights.shape

    def neighbors(i, n, wrap):
        if wrap:
            period = n - 1
            return (i - 1) % period, (i + 1) % period, 2
        lo, hi = max(0, i - 1), min(n - 1, i + 1)
        return lo, hi, hi - lo

    expected = np.empty((nz, nx, 3), dtype=np.float64)
    for z in range(nz):
        north, south, sz = neighbors(z, nz, wrap_z)
        for x in range(nx):
            west, east, sx = neighbors(x, nx, wrap_x)
            vx = (heights[z, east] - heights[z, west]) / (sx * dx)
            vz = (heights[south, x] - heights[north, x]) / (sz * dz)
            expected[z, x] = (-vx, vz, 1)
    return expected / np.linalg.norm(expected, axis=-1, keepdims=True)


def run_normal_checks():
    nx, nz = 33, 25
    dx, dz = 1.0, 2.0
    theta = 2 * np.pi * np.arange(nx) / (nx - 1)
    phi = 2 * np.pi * np.arange(nz) / (nz - 1)
    heights = 10 * np.cos(theta)[None, :] + (4 * np.sin(phi) + 3 * np.cos(phi))[:, None]
    heights[:, -1] = heights[:, 0]
    heights[-1, :] = heights[0, :]
    # The authored cell count is deliberately different from the exported
    # sample count; wrapping depends on physical region coverage, not resolution.
    domain = {"boundary": "periodic", "cellsX": 64, "cellsZ": 96}

    def manifest(start_x=0, start_z=0, cells_x=64, cells_z=96, boundary="periodic"):
        return {
            "world": {"domain": {**domain, "boundary": boundary}},
            "region": {"startX": start_x, "startZ": start_z, "cellsX": cells_x, "cellsZ": cells_z},
            "dimensions": {"sampleSpacingMeters": [dx, dz]},
        }

    full = terrain_normals(heights, manifest())
    # Closed-form centered differences of the sampled trigonometric functions
    # (not continuous derivatives and not another call to numpy.gradient).
    east = -10 * np.sin(theta) * np.sin(2 * np.pi / (nx - 1)) / dx
    south = (4 * np.cos(phi) - 3 * np.sin(phi)) * np.sin(2 * np.pi / (nz - 1)) / dz
    ex, so = np.meshgrid(east, south)
    exact = np.stack((-ex, so, np.ones_like(ex)), axis=-1)
    exact /= np.linalg.norm(exact, axis=-1, keepdims=True)
    np.testing.assert_allclose(full, exact, atol=1e-7, rtol=0)
    np.testing.assert_array_equal(full[:, 0], full[:, -1])
    np.testing.assert_array_equal(full[0], full[-1])
    assert full.dtype == np.float32
    np.testing.assert_allclose(np.linalg.norm(full, axis=-1), 1, atol=1e-7, rtol=0)

    cases = [
        ("partial X", heights[:, 4:29], manifest(8, 0, 48, 96), False, True),
        ("partial Z", heights[3:22, :], manifest(0, 12, 64, 72), True, False),
        ("partial both", heights[3:22, 4:29], manifest(8, 12, 48, 72), False, False),
        ("crop touching domain edge", heights[:, :17], manifest(0, 0, 32, 96), False, True),
        ("fractional crop", heights[:, 4:29], manifest(8.5, 0, 47.5, 96), False, True),
        ("closed", heights, manifest(boundary="closed"), False, False),
        ("open", heights, manifest(boundary="open"), False, False),
        ("two samples per axis", np.full((2, 2), 3.0), manifest(), True, True),
    ]
    for label, raster, metadata, wrap_x, wrap_z in cases:
        actual = terrain_normals(raster, metadata)
        np.testing.assert_allclose(
            actual, reference_normals(raster, dx, dz, wrap_x, wrap_z),
            atol=1e-7, rtol=0, err_msg=label,
        )
        if wrap_x:
            np.testing.assert_array_equal(actual[:, 0], actual[:, -1], err_msg=label)
        if wrap_z:
            np.testing.assert_array_equal(actual[0], actual[-1], err_msg=label)

    # The reported cosine fixture must expose the old one-sided seam.
    cosine = np.broadcast_to(10 * np.cos(theta), (33, 33)).copy()
    cosine[:, -1] = cosine[:, 0]
    legacy = terrain_normals(cosine, manifest(boundary="closed"))
    fixed = terrain_normals(cosine, manifest())
    def separation(a, b):
        a, b = a.astype(np.float64), b.astype(np.float64)
        return float(np.degrees(np.arctan2(np.linalg.norm(np.cross(a, b)), np.dot(a, b))))
    before = separation(legacy[16, 0], legacy[16, -1])
    after = separation(fixed[16, 0], fixed[16, -1])
    assert 21.7 < before < 21.8, before
    assert after == 0, after
    return {"cases": len(cases) + 2, "legacySeamDegrees": before, "wrappedSeamDegrees": after}


if __name__ == "__main__":
    print(run_normal_checks())
