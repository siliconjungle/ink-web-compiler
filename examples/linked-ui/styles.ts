export const styles = `
body { margin: 0; min-height: 100vh; display: flex; justify-content: center; align-items: center; background: #e1ebe8; font-family: Arial, sans-serif; color: #183f40 }
#card { width: 736px; height: 376px; display: flex; background: #fffaf0; border-radius: 24px; overflow: hidden }
#entry { width: 344px; padding: 0 40px; display: flex; flex-direction: column; justify-content: center; align-items: flex-start }
p, h1 { margin: 0 }
#issue { font-weight: bold; font-size: 12px; letter-spacing: 2px; color: #44756d }
#mark { display: inline-block; width: 10px; height: 10px; background: #d88837; border-radius: 50%; margin-right: 10px }
#title { font: 44px Georgia, serif; margin: 29px 0 12px }
#note { font-size: 17px; line-height: 26px; color: #436363; max-width: 315px }
#link { display: inline-block; margin-top: 35px; padding: 14px 22px; border-radius: 30px; background: #19544f; color: #fffaf0; font-size: 15px; text-decoration: none }
#meadow { width: 312px; position: relative; overflow: hidden; background: linear-gradient(#123455, #3f8590) }
#meadow span { position: absolute; border-radius: 50% }
#moon { background: #ffde97; width: 94px; height: 94px; left: 149px; top: 55px }
#star, #star2, #star3 { background: #ffe7ae; width: 4px; height: 4px }
#star { left: 49px; top: 57px; box-shadow: 35px -25px #fcdb8c, 217px 85px #fff2ce }
#star2 { left: 113px; top: 90px }
#star3 { left: 258px; top: 36px }
#north { width: 500px; height: 300px; top: 161px; left: -290px; background: #397b7b }
#east { width: 540px; height: 430px; top: 180px; left: 25px; background: #205961 }
#south { width: 675px; height: 405px; top: 248px; left: -385px; background: #123e46 }
#meadow #tree, #meadow #tree2 { border-left: 32px solid transparent; border-right: 32px solid transparent; border-bottom: 159px solid #123e46; top: 118px; left: 14px; border-radius: 0 }
#meadow #tree2 { top: 164px; left: 55px; border-bottom-width: 129px }
#light, #light2, #light3 { background: #ffe196; width: 7px; height: 7px; box-shadow: 0 0 10px #ffd262 }
#light { left: 135px; top: 283px }
#light2 { left: 202px; top: 238px; box-shadow: 0 0 10px #ffd262, -159px 76px 0 -1px #ffd262, 25px 58px 0 -2px #ffd262 }
#light3 { left: 256px; top: 313px }
@media (max-width: 760px) {
  #card { flex-direction: column; width: 312px; height: auto }
  #entry { width: auto; padding: 30px 24px }
  #title { font-size: 34px; margin-top: 20px }
  #note { font-size: 16px; line-height: 23px }
  #link { margin-top: 25px }
  #meadow { height: 345px }
}
`;
