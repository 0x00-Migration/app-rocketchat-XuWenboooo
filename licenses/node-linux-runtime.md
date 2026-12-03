# Bundled Node.js Linux runtime libraries

The build copies unmodified x86-64 shared libraries from the Ubuntu 24.04 libc6, libstdc++6, and libgcc-s1 binary packages. The pinned package hashes and individual copyright notices are included in `backend/node/licenses/` within the archive. The corresponding Ubuntu source packages are identified below. Their `.dsc` files list the original source archives and Ubuntu packaging changes from the same distribution directory.

- GNU C Library, Ubuntu package version `2.39-0ubuntu8.12`. [Ubuntu source manifest](https://archive.ubuntu.com/ubuntu/pool/main/g/glibc/glibc_2.39-0ubuntu8.12.dsc) · [Source directory](https://archive.ubuntu.com/ubuntu/pool/main/g/glibc/)
- GCC runtime libraries, Ubuntu package version `14.2.0-4ubuntu2~24.04.1`, with the GCC Runtime Library Exception documented in the package copyright notice. [Ubuntu source manifest](https://archive.ubuntu.com/ubuntu/pool/main/g/gcc-14/gcc-14_14.2.0-4ubuntu2~24.04.1.dsc) · [Source directory](https://archive.ubuntu.com/ubuntu/pool/main/g/gcc-14/)
