// pw 0.0.4 ships no types: it reads a hidden line from stdin
declare module "pw" {
    function pw(mask: string, callback: (password: string) => void): void;
    export default pw;
}
