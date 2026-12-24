import { useState } from "react";
import { Monitor, Smartphone, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";

/** Previews never execute markup or navigate away from the draft. */
export function ComposerPreview({ html, onClose }: { html: string; onClose?: () => void }) {
  const [mobile, setMobile] = useState(false);
  const dialog = !!onClose;
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https:; style-src 'unsafe-inline'">`;
  const view = (
    <section
      aria-label="Email preview"
      className={
        "flex min-w-0 flex-col rounded-2xl p-3 sm:p-5 " + (dialog ? "" : "bg-foreground/[0.04]")
      }
    >
      <div className="mb-4 flex items-center justify-between gap-3">
        {dialog ? (
          <DialogTitle className="mr-auto text-sm font-medium">Email preview</DialogTitle>
        ) : (
          <span className="text-[13px] font-medium text-muted-foreground">Email preview</span>
        )}
        <div className="flex gap-1 rounded-lg bg-foreground/5 p-1">
          {[false, true].map((small) => {
            const Icon = small ? Smartphone : Monitor;
            return (
              <button
                key={String(small)}
                type="button"
                aria-label={small ? "Mobile preview" : "Desktop preview"}
                aria-pressed={small === mobile}
                onClick={() => setMobile(small)}
                className="rounded-md px-2.5 py-1.5 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              >
                <Icon className="size-4" />
              </button>
            );
          })}
        </div>
        {dialog && (
          <DialogClose asChild>
            <Button size="icon" variant="ghost" aria-label="Close preview">
              <X />
            </Button>
          </DialogClose>
        )}
      </div>
      <iframe
        title="Email content"
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={
          "<!doctype html>" +
          policy +
          html.replace(/^<!doctype html>/i, "").replace(/href="[^"]+"/g, 'href="#"')
        }
        className={
          "mx-auto min-h-[clamp(320px,64dvh,640px)] w-full flex-1 rounded-xl bg-white shadow-sm " +
          (mobile ? "max-w-[320px]" : "")
        }
      />
    </section>
  );
  if (!onClose) return view;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showOverlay
        className="max-h-[92dvh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto rounded-2xl p-0"
      >
        {view}
      </DialogContent>
    </Dialog>
  );
}
