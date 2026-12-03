"""Compose the Foliwake lockup SVG: plant mark (on-light) + traced wordmark.

Canvas 2149x732 (same as foliwake-logo-concept-v1.png).
"""
import re
import sys

mark_svg, word_svg, out = sys.argv[1:4]

mark = open(mark_svg).read()
mark_paths = re.findall(r'<path[^>]*/>', mark, re.S)
vb = [float(v) for v in re.search(r'viewBox="([^"]+)"', mark).group(1).split()]

word = open(word_svg).read()
word_d = re.findall(r'<path d="([^"]+)"', word, re.S)
word_d = ' '.join(' '.join(d.split()) for d in word_d)

W, H = 2149, 732
PLANT_H = 500
scale = PLANT_H / vb[3]
plant_w = vb[2] * scale
LETTERS_W = 1345      # wordmark ink width in canvas px
GAP = 60
margin = (W - (plant_w + GAP + LETTERS_W)) / 2
plant_x, plant_y = margin, (H - PLANT_H) / 2
letters_x = plant_x + plant_w + GAP
dx = letters_x - 692  # ink starts 20 px into the crop taken at x=672

WORD_COLOR = '#03452E'  # sampled from the concept wordmark

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}">
<title>Foliwake</title>
<g transform="translate({plant_x:.2f},{plant_y:.2f}) scale({scale:.6f}) translate({-vb[0]:g},{-vb[1]:g})">
{chr(10).join(mark_paths)}
</g>
<g transform="translate({672 + dx:.2f},244) scale({1/3:.6f}) translate(0,930) scale(0.1,-0.1)" fill="{WORD_COLOR}">
<path d="{word_d}"/>
</g>
</svg>
'''
open(out, 'w').write(svg)
print(f'plant x={plant_x:.1f} w={plant_w:.1f}, letters x={letters_x:.1f}')
