"""Canonical macro normals for the decoded World height lattice."""

import numpy as np


def _full_period_axes(manifest):
    world = manifest.get("world")
    domain = world.get("domain") if isinstance(world, dict) else None
    region = manifest.get("region")
    if (not isinstance(domain, dict) or domain.get("boundary") != "periodic"
            or not isinstance(region, dict)):
        return False, False

    def covers(axis):
        cells = domain.get(f"cells{axis}")
        start = region.get(f"start{axis}")
        extent = region.get(f"cells{axis}")
        return (type(cells) is int and cells > 0
                and type(start) in (int, float) and start == 0
                and type(extent) in (int, float) and extent == cells)

    return covers("X"), covers("Z")


def terrain_normals(heights, manifest):
    """Reconstruct physical normals before slicing the lattice into tiles.

    Periodic exports duplicate the final sample of each complete domain axis.
    Across that seam, the previous unique sample is at -2 and the next at 1.
    Crops without a full period have no outside samples: keep their one-sided
    derivative rather than incorrectly joining two unrelated crop borders.
    """
    dx, dz = manifest["dimensions"]["sampleSpacingMeters"]
    south, east = np.gradient(heights, dz, dx, edge_order=1)
    wrap_x, wrap_z = _full_period_axes(manifest)
    if wrap_x:
        seam = (heights[:, 1] - heights[:, -2]) / (2 * dx)
        east[:, 0] = east[:, -1] = seam
    if wrap_z:
        seam = (heights[1, :] - heights[-2, :]) / (2 * dz)
        south[0, :] = south[-1, :] = seam

    # Rows point south, while Blender's Y points north.
    normals = np.stack((-east, south, np.ones_like(east)), axis=-1)
    normals /= np.linalg.norm(normals, axis=-1, keepdims=True)
    return normals.astype(np.float32)
