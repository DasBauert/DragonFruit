# Contact Cone

The contact cone is the terminal piece that interfaces a support with the model.

## What it is

- The final support piece that touches the model.
- A cone with a small contact end and a larger socket side.

## Geometry

- Tip: the small contact face that touches the model.
- Cone body: the tapered section between the tip and socket.
- Socket side: connects directly to a joint, with no shaft between them.

## Behavior

- The cone axis follows the averaged surface normal under the contact footprint.
- The tip may embed slightly into the model surface.
- The cone is the terminal element for support types that end on the model.

## Tip shapes

The tip is one of two shapes, chosen with **Tip Shape** in the support settings
(`tip.type`, `'disk'` or `'sphere'`):

- **Disk** (the default): a flat nib against the model whose standoff grows with
  the tilt between surface and cone axis. See [Contact Disk](contact-disk.md).
- **Ball**: a ball of its own diameter (**Ball Diameter**, `tip.ballDiameterMm`)
  that reaches **Ball Depth** (`tip.penetrationMm`) into the model. Its centre
  sits `radius − depth` off the contact point along the surface normal, and the
  cone body grows from that centre. The ball is never smaller than the contact
  diameter, where the cone's flat end would stand out of it.

Ball is an experiment: **Ball Tips** in the Experiments settings, off by
default (`ball-tips`, `src/supports/Settings/ballTipsExperiment.ts`). With it
off, Tip Shape is hidden and the settings store keeps every tip a disk, whatever
a preset, a scene or a settings code asks for. Supports are then built, coded and
printed as they were before ball tips. Ball tips already in a scene stay balls.

The geometry lives in `src/supports/SupportPrimitives/ContactCone/tipGeometry.ts`.
Every place that needs where the cone starts asks it, through `getTipStandoff`
(nib thickness or ball centre) and `getTipBallRadius`: the builders, placement,
joint and contact drags, the renderers, the slicer, the mesh export and the
resin estimate.

### Island prevention

A ball on a tilted cone hangs its underside below the cone. That underside is
the first part of the tip to print, and where it lies outside the cone it starts
a layer in mid-air: an island under the support. **Island Prevention**
(`tip.ballIslandPrevention`, on by default) shrinks such a ball until its lowest
point lies inside the cone.

With the cone axis tilted θ from straight down, the point a radius R below the
ball's centre lies `R·cosθ` along the axis and `R·sinθ` off it. The cone's
radius there is `r_c + k·R·cosθ`, where `r_c` is the contact radius and `k` is
how fast the cone widens towards the body radius over its length. The ball keeps
`R·sinθ ≤ 0.9·(r_c + k·R·cosθ)`, so

```
R ≤ 0.9·r_c / (sinθ − 0.9·k·cosθ)     (no limit when the denominator is ≤ 0)
```

and `R ≤ L / cosθ`, so the point stays on the cone. The remaining tenth is room
for the slicer to round it. When the lowest point is inside the cone, so is the
segment from it up to the centre, so every layer of the ball overlaps the cone in
the same layer. A cone that does not leave the ball downward gets a ball of the
contact radius. A straight-down cone keeps the authored ball. Steeper cones get
smaller balls, never below the contact radius.

Without island prevention the ball keeps its diameter at any tilt.

### Printed ball

The slicer and the mesh export keep the ball's centre where the preview has it,
so the cone keeps its axis. The slicer also shrinks the ball with the material's
**3DAA tip shrink**, as it shrinks the nib; the mesh export keeps the full ball.
A smaller ball on the same cone still holds the island rule: the contact radius
shrinks with it and the cone only widens faster. Where the ball does not reach
its depth (the authored one, or the material's tip offset when that is deeper,
as for the nib), a neck of contact radius runs from the centre into the model
(`getPrintedBall`).

Wherever the ball is drawn or printed, it gets twice the segments of the tip
sphere in the same place (`BALL_TIP_SEGMENT_FACTOR`), so a ball much wider than
the contact stays round. The batched viewport draws ball tips from a sphere of
their own for this, so a disk tip's sphere is unchanged.

## Constraints

- The contact face touches the model only.
- The socket side connects to a joint only.
- It does not connect directly to a shaft.
- The contact point is the highest point of the support: the cone leaves it
  downward, and its socket end stays at or below the tip.

## Related

- [Trunk](trunk.md)
- [Branch](branch.md)
- [Leaf](leaf.md)
- [Twig](twig.md)
- [Stick](stick.md)
- [Contact Tip Research](contact-tip-research.md)

