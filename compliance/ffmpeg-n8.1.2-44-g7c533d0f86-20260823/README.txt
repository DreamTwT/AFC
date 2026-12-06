AIFISHER bundled FFmpeg runtime

Runtime version:
  n8.1.2-44-g7c533d0f86-20260823

Binary distribution:
  BtbN/FFmpeg-Builds release id 375219231, published 2026-08-23T13:30:00Z
  GitHub asset id 526248928
  ffmpeg-n8.1-latest-win64-lgpl-shared-8.1.zip
  SHA-256 5a8278d43291930cc36e4da4486cf57f1ba7c1e88058addb4fc81fb32541e003

The release tag named "latest" is mutable, so this archive is identified by its
release/asset ids, publication time, exact byte length, SHA-256, FFmpeg source
commit and BtbN build-repository commit. The original downloaded ZIP and the
publisher's checksum file are retained under distribution/.

AIFISHER ships ffmpeg.exe, ffprobe.exe and their exact shared DLL set. It intentionally
does not ship ffplay.exe. AIFISHER invokes FFmpeg tools as separate processes and does
not modify them. This build disables libx264 and libx265; AIFISHER video editing uses
libopenh264 instead.

License:
  GNU Lesser General Public License v3.0 or later (LGPL-3.0-or-later), plus the
  separately licensed optional libraries listed by the pinned build materials.
  LICENSE.txt and COPYING.LGPLv3 contain the LGPL text; COPYING.GPLv3 contains the
  incorporated GPL terms.

Corresponding source and build materials:
  source/ffmpeg-source.tar.gz
    FFmpeg commit 7c533d0f86f13a06ec93968f6194349665b3536a
  source/BtbN-FFmpeg-Builds-source.tar.gz
    BtbN/FFmpeg-Builds commit 48576f197ad1c2afb2e0b8efe204919a1afbff54
  build/configuration.txt
    Exact configure line reported by the distributed executable.

The pinned BtbN source archive contains the Docker build definitions, dependency
versions, retrieval instructions and patches used to create the distribution.
See SOURCE-OFFER.txt for the in-product location of these materials.
