import { cva, type VariantProps } from "class-variance-authority";
import { Root as SlotRoot } from "radix-ui/slot";
import type { ComponentProps } from "react";
import { cn } from "../cn";

export const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm font-medium transition-[color,background-color,border-color,opacity,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none select-none cursor-pointer focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-accent text-accent-fg hover:opacity-90",
        secondary: "bg-secondary text-secondary-fg border border-line-subtle hover:bg-elevated",
        outline: "border border-line bg-transparent text-fg hover:bg-elevated",
        ghost: "bg-transparent text-fg hover:bg-elevated",
        destructive: "bg-error text-error-fg hover:opacity-90",
        link: "bg-transparent text-accent underline-offset-4 hover:underline",
      },
      size: {
        xs: "h-6 px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3.5",
        default: "h-8 px-3 text-sm",
        lg: "h-9 px-4 text-sm",
        "icon-xs": "size-6 p-0 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-7 p-0 [&_svg:not([class*='size-'])]:size-3.5",
        icon: "size-8 p-0",
      },
    },
    compoundVariants: [{ variant: "link", className: "h-auto px-0 active:scale-100" }],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

export function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  type,
  ...props
}: ButtonProps) {
  const classes = cn(buttonVariants({ variant, size }), className);
  if (asChild) {
    return (
      <SlotRoot
        data-slot="button"
        {...(type !== undefined ? { type } : {})}
        className={classes}
        {...props}
      />
    );
  }
  return <button data-slot="button" type={type ?? "button"} className={classes} {...props} />;
}
