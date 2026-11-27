import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx, type ClassValue } from "clsx";
import type { ComponentProps } from "react";
import { twMerge } from "tailwind-merge";

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Shared shadcn/ui Button pattern with Vexel design variants.
const buttonVariants = cva("action", {
  variants: { variant: { primary: "action-primary", outline: "action-outline", ghost: "action-ghost" } },
  defaultVariants: { variant: "primary" },
});

export function Button({ asChild, variant, className, ...props }: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Component = asChild ? Slot : "button";
  return <Component data-slot="button" className={cn(buttonVariants({ variant }), className)} {...props} />;
}
