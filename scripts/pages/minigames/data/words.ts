/**
 * Five Letters answer words: common English five-letter words (plus a few movement-themed ones), written for this
 * game. Not another game's answer list. Guesses outside this list are checked with dictionaryapi.dev (see
 * games/fiveletters.ts). Space-separated to keep the file small; split once on load.
 */
const RAW = `
	about above abuse actor acute admit adopt adult after again agent agree ahead alarm
	album alert alike alive allow alone along alter among anger angle angry apart apple
	apply arena argue arise armor array arrow aside asset audio audit avoid award aware
	badly baker basic basis beach begin being below bench bhops birth black blade blame
	blank blast blend blind block blood bloom board boast bonus boost booth bound brain
	brake brand brass brave bread break breed brick bride brief bring broad broke brown
	brush build built bunny burst buyer cabin cable candy cargo carry catch cause chain
	chair chalk charm chart chase cheap check cheek chess chest chief child chill choir
	chord civil claim clash class clean clear clerk click cliff climb clock close cloth
	cloud coach coast color couch could count court cover crack craft crash crazy cream
	crime crisp cross crowd crown crude curve cycle daily dance dated dealt death debut
	delay depth dirty doubt dozen draft drain drama drank drawn dream dress dried drift
	drill drink drive drove dwarf eager early earth eight elbow elect elite empty enemy
	enjoy enter entry equal error event every exact exist extra faint faith false fancy
	fault feast fence fever fiber field fifth fifty fight final first flame flash fleet
	flesh float flock flood floor flour fluid focus force forge forth forty forum found
	frame frank fresh front frost fruit fully funny ghost giant given glass glide globe
	glory glove grace grade grain grand grant grape graph grass grave great greed green
	greet grief grill grind gross group grove guard guess guest guide habit happy harsh
	heart heavy hedge hello hobby honey honor horse hotel house human humor hurry ideal
	image imply index inner input irony issue ivory jelly jewel joint judge juice jumps
	knife knock known label labor large laser later laugh layer learn lease least leave
	ledge legal lemon level lever light limit linen liver local lodge logic loose lover
	lower loyal lucky lunch magic major maker march match maybe mayor medal media mercy
	merit metal meter might minor model money month moral motor mount mouse mouth movie
	music naked nerve never newly night noble noise north novel nurse ocean offer often
	olive onion opera orbit order organ other outer owner paint panel paper party pasta
	patch pause peace pearl pedal phase phone photo piano piece pilot pinch pitch pizza
	place plain plane plant plate plaza point polar porch pound power press price pride
	prime print prior prize proof proud prove pulse punch pupil queen query quick quiet
	quite quote radar radio raise rally ramps ranch range rapid ratio reach react ready
	realm rebel refer relax relay reply rider ridge rifle right rigid rival river roast
	robot rocky rough round route royal rural saint salad sauce scale scare scene scope
	score scout screw sense serve seven shade shake shall shape share shark sharp sheep
	sheet shelf shell shift shine shirt shock shoot shore short shout sight silly since
	skill skull slate sleep slice slide slope small smart smell smile smoke snack snake
	solar solid solve sorry sound south space spare spark speak speed spend spice spike
	spine spite split spoon sport spray squad stack staff stage stair stake stamp stand
	stare start state steam steel steep stick still stock stone stool storm story stove
	strap straw strip stuck study stuff style sugar suite sunny super surfs surge swamp
	sweet swift swing sword table taste teach thank theft theme there thick thief thing
	think third thorn those three threw throw thumb tiers tiger tight timer title toast
	today token tooth topic torch total touch tough tower toxic trace track trade trail
	train trait treat trend trial tribe trick tried troop truck truly trunk trust truth
	tumor twice twist ultra uncle under union unity until upper upset urban usage usual
	valid value valve vapor video vigor viral virus visit vital vivid vocal voice voter
	wagon waste watch water weary weird whale wheat wheel where which while white whole
	whose width woman world worry worse worst worth would wound wrist write wrong yacht
	yield young youth zebra zones
`;

export const ANSWERS: readonly string[] = RAW.trim().split(/\s+/);
