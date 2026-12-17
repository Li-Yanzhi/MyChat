//go:build js && wasm

package main

import (
	"github.com/makiuchi-d/gozxing"
	"github.com/makiuchi-d/gozxing/qrcode"
	"image"
	"syscall/js"
)

func matrix(_ js.Value, args []js.Value) any {
	text := args[0].String()
	if len(text) > 512 {
		return nil
	}
	code, err := qrcode.NewQRCodeWriter().Encode(text, gozxing.BarcodeFormat_QR_CODE, 0, 0, map[gozxing.EncodeHintType]interface{}{gozxing.EncodeHintType_ERROR_CORRECTION: "M"})
	if err != nil {
		return nil
	}
	size := code.GetWidth()
	raw := make([]byte, size*size)
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			if code.Get(x, y) {
				raw[y*size+x] = 1
			}
		}
	}
	out := js.Global().Get("Uint8Array").New(len(raw))
	js.CopyBytesToJS(out, raw)
	return out
}
func read(_ js.Value, args []js.Value) (result any) {
	defer func() {
		if recover() != nil {
			result = ""
		}
	}()
	w, h := args[0].Int(), args[1].Int()
	if w <= 0 || h <= 0 || w > 1400 || h > 1400 {
		return ""
	}
	pic := image.NewRGBA(image.Rect(0, 0, w, h))
	js.CopyBytesToGo(pic.Pix, args[2])
	bm, err := gozxing.NewBinaryBitmapFromImage(pic)
	if err != nil {
		return ""
	}
	value, err := qrcode.NewQRCodeReader().DecodeWithoutHints(bm)
	if err != nil {
		return ""
	}
	return value.GetText()
}
func main() {
	js.Global().Set("mychatMatrix", js.FuncOf(matrix))
	js.Global().Set("mychatReadQR", js.FuncOf(read))
	select {}
}
