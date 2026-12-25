from kit import *


DETAIL = 1.0


def build():
    # cream roof, white belt stripe painted into the doors and fenders
    p = car(4.0, 1.9, 'peach', tyre=0.4108, roof='cream', side=lambda x, k: 'white' if k == 1 else None)
    return finish(join(p, 'car'), mass=7.699, lod=[0.5, 0.36])
