import { View, div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { props, theme, closeOverlay } from "herdr";

export default class AttachmentPreview extends View {
  render(){
    const t=/** @type {Record<string,import("gpui-kit").Color>} */(theme());
    const p=props()??{};
    const id=typeof p.id==="string" && /^preview-[A-Za-z0-9]{6}$/.test(p.id)?p.id:null;
    const name=typeof p.name==="string"?p.name:"Image";
    return v_flex().size_full().min_h(0).p(12).gap(8).bg(t.background)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).font_medium().child(name))
        .child(div().px(9).py(4).rounded(6).border_1().border_color(t.input).cursor_pointer().hover(h=>h.bg(t.hover)).on_click(()=>closeOverlay(p.overlay)).child("Close")))
      .child(div().flex_1().min_h(0).w_full().rounded(6).bg(t.surface).flex().items_center().justify_center()
        .child(id?image(".swarm-previews/"+id+"/detail.png").id(id).size_full():div().text_color(t.dim).child("Preview unavailable")))
      .child(div().text_size(10).text_color(t.dim).child("Local preview · image quality for the agent may differ"));
  }
}
