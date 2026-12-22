import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from 'lucide-react';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

/** shadcn/ui toaster, themed to Twiggy (always light; the app has no dark mode). */
const Toaster = (props: ToasterProps) => (
  <Sonner
    theme="light"
    className="toaster group"
    icons={{
      success: <CircleCheckIcon className="size-4" />,
      info: <InfoIcon className="size-4" />,
      warning: <TriangleAlertIcon className="size-4" />,
      error: <OctagonXIcon className="size-4" />,
      loading: <Loader2Icon className="size-4 animate-spin" />,
    }}
    style={
      {
        '--normal-bg': '#1f271f',
        '--normal-text': '#fffcf6',
        '--normal-border': '#1f271f',
        '--border-radius': '12px',
      } as React.CSSProperties
    }
    {...props}
  />
);

export { Toaster };
