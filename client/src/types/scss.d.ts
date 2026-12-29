declare module "*.css";

declare module "*.scss" {
  export const content: { [className: string]: string };
  export default content;
}

declare module "*.svg" {
  const value: string;
  export default value;
}

declare module "*.png" {
  const value: string;
  export default value;
}
