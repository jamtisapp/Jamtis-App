/* ----------------------------------------------------------------------------
   three.js, self-hosted.

   Everything the 3D chart needs comes from this origin and nowhere else. The
   upstream project loaded three from a CDN through an import map; on a Monero
   site that hands every visitor's IP address to a third party on page load,
   which is exactly the thing this product exists to avoid. So the file is
   vendored, and this shim exists to carry its provenance in code rather than in
   a changelog nobody reads.

   file    : ./three.module.min.js
   version : three r169 (0.169.0)
   source  : https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.min.js
   bytes   : 687458
   sha256  : f7cee3c7533449a1505cc12cb5128b89e3d4fd3d7ea62b05f9f5464a217472ee

   Verify it is unmodified upstream code:
     curl -sL https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.min.js | sha256sum

   This is the project's first real dependency and it is not small: 687 KB of
   the ~700 KB the terminal page ships. A voxel chart is not honestly buildable
   without a WebGL library, so the cost is real and stated rather than hidden.
   Only /terminal.html loads it; every other page stays dependency-free.
---------------------------------------------------------------------------- */

export * from './three.module.min.js'
