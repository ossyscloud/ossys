"""gen.py <webgpu.h> <ossys_webgpu.c> <out.c>: the functions of webgpu.h that ossys_webgpu.c does not define.

The references (AddRef, Release) of what there is go to its two functions, a label set later does nothing, and
wgpuGetProcAddress knows them all. Every other function says that it is not provided, by name, and ends the program.
"""
import re
import sys

header, written, out = sys.argv[1:]
text = re.sub(r"/\*.*?\*/", "", open(header).read(), flags=re.S)
have = set(re.findall(r"^[A-Za-z][\w \*]*?\b(wgpu\w+)\(", open(written).read(), flags=re.M))
functions = re.findall(r"^WGPU_EXPORT (.*?)\b(wgpu\w+)\((.*?)\) WGPU_FUNCTION_ATTRIBUTE;", text, flags=re.M)
assert len(functions) > 150, "webgpu.h does not read as it did"
unknown = have - {name for _, name, _ in functions}
assert not unknown, f"not in webgpu.h: {unknown}"
here = ("Instance", "Adapter", "Device", "Queue", "Buffer", "ShaderModule", "ComputePipeline", "BindGroupLayout", "BindGroup", "CommandEncoder", "ComputePassEncoder", "CommandBuffer")
lines = ["// Written by toolchains/ports/webgpu/gen.py.", "#include <string.h>", "#include <webgpu/webgpu.h>", '#include "ossys_webgpu.h"']
missing = []
for result, name, args in functions:
    if name in have or name == "wgpuGetProcAddress":
        continue
    result = result.replace("WGPU_NULLABLE", "").strip()
    first = args.split(",")[0].split()[-1]
    m = re.fullmatch(r"wgpu(\w+?)(AddRef|Release|SetLabel)", name)
    if m and m[1] in here:
        body = "(void)label;" if m[2] == "SetLabel" else f"ossys_wgpu_{'add_ref' if m[2] == 'AddRef' else 'release'}({first});"
        lines.append(f"{result} {name}({args}) {{ {f'(void){first}; ' if m[2] == 'SetLabel' else ''}{body} }}")
    else:
        missing.append(name)
        unused = " ".join(f"(void){a.split()[-1].lstrip('*')};" for a in args.split(",") if a.strip() not in ("", "void"))
        lines.append(f'{result} {name}({args}) {{ {unused} ossys_wgpu_missing("{name}"); }}')
lines.append("WGPUProc wgpuGetProcAddress(WGPUStringView name) {")
lines.append("  static const struct { const char *name; WGPUProc proc; } all[] = {")
lines += [f'    {{"{name}", (WGPUProc){name}}},' for _, name, _ in functions if name not in missing]
lines.append("  };")
lines.append("  size_t n = !name.data ? 0 : name.length == WGPU_STRLEN ? strlen(name.data) : name.length;")
lines.append("  for (size_t i = 0; i < sizeof all / sizeof *all; i++) if (strlen(all[i].name) == n && !memcmp(all[i].name, name.data, n)) return all[i].proc;")
lines.append("  return NULL;\n}")
open(out, "w").write("\n".join(lines) + "\n")
print(f"webgpu: {len(functions) - len(missing)} of {len(functions)} functions; {len(missing)} say they are not provided")
