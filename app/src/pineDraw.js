// Pine 绘图对象的读取器：从运行时 ctx.plots 里把 table / label / box / line 取出来。
//
// 历史：这个文件原来还有一套 canvas 画笔（drawTable / drawLabel / drawBox / drawLine …），
// 因为 PineTS 只记录绘图对象、不渲染。迁移到 Vela 后，这些对象由内核自己画（native 原语），
// 所以画笔全部删除；只留 collectDrawings 供自检（selftest35）核对「脚本到底产生了什么」。
//
// 注意：xloc.bar_time 的对象在运行时里丢了 x（time 序列未实现），读取方要自己跳过这类。

/** 取出运行时记录的绘图对象（去重、去已删除） */
export function collectDrawings(plots) {
  const take = (key) => {
    const p = plots && plots[key];
    const data = p && p.data;
    if (!Array.isArray(data)) return [];
    const out = [];
    for (const entry of data) {
      const vals = entry && entry.value;
      if (!Array.isArray(vals)) continue;
      for (const v of vals) if (v && !v._deleted) out.push(v);
    }
    return out;
  };
  return {
    tables: take('__tables__'),
    labels: take('__labels__'),
    boxes: take('__boxes__'),
    lines: take('__lines__')
  };
}